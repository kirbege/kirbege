/**
 * A check of a send log on its own, with no usage ledger: how the usage was sent, read for the patterns that lose,
 * double or move usage (`kirbege check`). The file is a recording made by `kirbege record`, or a production
 * send log in the same format.
 *
 * It cannot say whether all usage was sent: that needs the application's own record of what was used (`assure`).
 * What it reads is the provider's answer where the log holds one, and otherwise the provider's rules as Kirbege
 * models them: nothing here is a measured loss.
 */
import { Decimal } from './decimal.js';
import { METER_PROFILES, METER_PROFILE_NAMES, arrivalError, parseTimestamp, type MeterConfig, type MeterProfile } from './meter.js';
import { providerName } from './labels.js';
import { maxOf, minOf } from './extent.js';
import { parseRecording, type RecordedEvent, type RecordingOptions } from './recorded.js';

export type SendCheckName =
  | 'resend_grew' | 'never_resent' | 'failed_not_resent' | 'after_invoice_closed' | 'total_fell'
  | 'window_replaced' | 'no_identifier' | 'no_timestamp' | 'identifier_reused' | 'refused_repeatedly'
  | 'arrived_in_grace' | 'failed_without_identifier' | 'window_repeated' | 'counted_again';

/** problem: usage the provider did not count, by its answer or its rules, or whose send failed and was not repeated. risk: a way of sending that loses or doubles usage when something fails. */
export type SendCheckLevel = 'problem' | 'risk' | 'note';

export interface SendFinding {
  check: SendCheckName;
  level: SendCheckLevel;
  title: string;
  advice: string;
  /** Events (or, for refused_repeatedly, identifiers) the finding is about. */
  events: number;
  /** Units concerned, where the finding has an amount. */
  units?: string;
  /** Units given back (a refund, a correction: sent as a negative quantity), never taken off `units`. */
  unitsGivenBack?: string;
  /** When the events are of more than one meter: `units` split by event name, since a request and a byte do not add up. */
  unitsByEventName?: Record<string, string>;
  /** With `unitsByEventName`: the title with no meter named and no units ("units of 2 meters"), for where names are not kept (a drill's scorecard). */
  titleInTotal?: string;
  /** Up to five, as "line 12: <identifier> · <customer> · 40 units · 2026-01-31T23:10:00Z". */
  examples: string[];
}

export interface SendCheckResult {
  source: string;
  provider?: string;
  sessions: number;
  /** Lines of the file: requests the application made. */
  requests: number;
  events: number;
  /** Events the provider accepted. */
  delivered: number;
  customers: number;
  from?: string;
  to?: string;
  /** The period ends used, and whether they were taken as calendar months for want of any given. */
  periodEnds: { at: string; assumed: boolean }[];
  findings: SendFinding[];
  /** What the file could not show, and why. */
  notChecked: string[];
}

export interface SendCheckOptions {
  recording?: RecordingOptions;
  /** The meter's settings, where known: aggregation, eventTimeWindow, dedupeWindowHours, lateArrivalGraceSeconds. */
  meter?: Partial<MeterConfig>;
  /** The ends of billing periods inside the log (ISO-8601). Without any, calendar months in UTC are taken. */
  periodEnds?: string[];
}

interface Sent {
  e: RecordedEvent;
  line: number;
  /** When the request arrived, in ms; NaN when the line has no sentAt. */
  at: number;
  /** The event's own time; null when it has none the provider can read. */
  ts: number | null;
  q: Decimal | null;
  /** A fault or an error kept it from the provider, or no answer came. */
  failed: boolean;
  /**
   * Failed, and the log does not say whether the provider took it: a real provider's 5xx, or no answer at all, can
   * come after the event was counted. Not so in a recording: there the recorder is the provider and names the fault
   * that kept the request from it.
   */
  open: boolean;
  /** The answer, for an example's line: "HTTP 503", "no answer". */
  answered: string;
  /** The provider answered it with a refusal. */
  refused: boolean;
  hasId: boolean;
  /** The provider requires an identifier and the event has none (Lago, Orb, Metronome, OpenMeter). */
  lacksRequiredId: boolean;
}

const HOUR = 3_600_000;
const fmt = (d: Decimal) => d.toString();
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const span = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < HOUR ? `${Math.round(ms / 60_000)} min` : ms < 48 * HOUR ? `${(ms / HOUR).toFixed(1).replace(/\.0$/, '')} h` : `${Math.round(ms / (24 * HOUR))} days`);
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

function quantityOf(q: string): Decimal | null {
  try {
    const d = new Decimal(q);
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

/** Reads the file line by line, keeping each line's own account of what happened to the request. */
function read(text: string, source: string, opts: RecordingOptions): { sessions: Map<string, Sent[]>; requests: number; provider?: string; failedLines: number } {
  const sessions = new Map<string, Sent[]>();
  let requests = 0;
  let failedLines = 0;
  let provider: string | undefined;
  text.split(/\r?\n/).forEach((raw, idx) => {
    const line = raw.trim();
    if (!line) return;
    // One line at a time: the line number is kept, and a file with several sessions is read session by session.
    const { session: _only, ...lineOpts } = opts;
    const events = parseRecording(line, source, { ...lineOpts, keepRefused: true }).map((e) => ({ ...e, ...(e.refused ? { refused: { ...e.refused, ref: `${source}:${idx + 1}` } } : {}) }));
    const rec = JSON.parse(line) as { session?: unknown; status?: unknown; outcome?: unknown; sentAt?: unknown; provider?: unknown; fault?: unknown };
    if (opts.session !== undefined && String(rec.session ?? '') !== opts.session) return;
    requests++;
    if (typeof rec.provider === 'string' && provider === undefined) provider = rec.provider;
    const status = typeof rec.status === 'number' ? rec.status : undefined;
    // "unknown" is what a send log writes when no answer came: a failed send with no status.
    const failed = rec.outcome === 'failed' || rec.outcome === 'unknown';
    const refused = !failed && (rec.outcome === 'rejected' || (status !== undefined && status >= 400));
    // A 5xx, a timeout (408), a conflict (409) or no answer does not say whether the event was taken; a 429 says it was not.
    const open = failed && typeof rec.fault !== 'string' && (status === undefined || status >= 500 || status === 408 || status === 409);
    const answered = status !== undefined ? `HTTP ${status}` : 'no answer';
    if (failed) failedLines++;
    const at = typeof rec.sentAt === 'string' ? (parseTimestamp(rec.sentAt) ?? NaN) : NaN;
    const session = rec.session === undefined || rec.session === null ? '' : String(rec.session);
    const list = sessions.get(session) ?? [];
    for (const e of events) {
      list.push({ e, line: idx + 1, at, ts: e.timeAssumed ? null : parseTimestamp(e.timestamp), q: quantityOf(e.quantity), failed, refused, open, answered, hasId: !/^(auto|unreadable|missing-[a-z-]+):/.test(e.id), lacksRequiredId: /^missing-[a-z-]+:/.test(e.id) });
    }
    sessions.set(session, list);
  });
  return { sessions, requests, failedLines, ...(provider !== undefined ? { provider } : {}) };
}

/**
 * The events refused for want of an identifier that no later send in the log makes good. A later event with an
 * identifier, taken by the provider, for the same customer, event name, quantity and time is the same usage sent
 * again; each stands for one refused event. An event with no time of its own is matched to nothing.
 */
function notSentAgain(refused: Sent[], items: Sent[]): Sent[] {
  if (refused.length === 0) return refused;
  const sameUsage = (s: Sent) => [s.e.eventName, s.e.customer, s.e.quantity, s.e.timestamp].join('\u0000');
  const place = new Map(items.map((s, i) => [s, i]));
  const taken = new Map<string, number[]>();
  items.forEach((s, i) => {
    if (!s.hasId || s.failed || s.refused || s.e.timeAssumed) return;
    taken.set(sameUsage(s), [...(taken.get(sameUsage(s)) ?? []), i]);
  });
  return refused.filter((s) => {
    const later = s.e.timeAssumed ? undefined : taken.get(sameUsage(s));
    const at = later?.findIndex((i) => i > place.get(s)!) ?? -1;
    if (at < 0) return true;
    later!.splice(at, 1);
    return false;
  });
}

interface Tally { events: number; units: Decimal; back: Decimal; examples: string[]; extra: number; latest: number; byName: Map<string, Decimal>; /** Word the title with no meter named. */ unnamed?: boolean }
const example = (s: Sent, note = '') => `line ${s.line}: ${s.hasId ? s.e.id : '(no identifier)'} · ${s.e.customer} · ${s.e.quantity} ${s.e.quantity === '1' ? 'unit' : 'units'}${Number.isNaN(s.at) ? '' : ` · sent ${iso(s.at)}`}${note ? ` · ${note}` : ''}`;

/** Calendar month starts (UTC) from `from` to `to`, both included. */
function monthStarts(from: number, to: number): number[] {
  const out: number[] = [];
  const d = new Date(from);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  while (t <= to) {
    if (t >= from) out.push(t);
    const n = new Date(t);
    t = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1);
  }
  return out;
}

export function checkRecording(text: string, source: string, opts: SendCheckOptions = {}): SendCheckResult {
  const { sessions, requests, provider, failedLines } = read(text, source, opts.recording ?? {});
  const profile = METER_PROFILES[(METER_PROFILE_NAMES as readonly string[]).includes(provider ?? '') ? (provider as MeterProfile) : 'stripe'];
  const meter = { ...profile, ...(opts.meter ?? {}) };
  const providerWord = providerName(provider);
  // A provider that does not refuse a request whole (Orb) answers 4xx and lists the events that failed. Whether it
  // kept the others of that request is not documented; the model keeps them, as `assure` and the drill's totals
  // do, so only the events its rules refuse count as refused here. A 4xx with no event the rules refuse (a bad
  // key, a body it could not read) stays refused whole.
  let keptOfPartRefusals = 0;
  if (!meter.batchAtomic) {
    for (const items of sessions.values()) {
      const byLine = new Map<number, Sent[]>();
      for (const s of items) if (s.refused) byLine.set(s.line, [...(byLine.get(s.line) ?? []), s]);
      for (const group of byLine.values()) {
        if (group.length < 2) continue;
        const bad = group.filter((s) => arrivalError(meter, s.e, parseTimestamp(s.e.timestamp), Number.isNaN(s.at) ? null : s.at) !== null);
        if (bad.length === 0 || bad.length === group.length) continue;
        for (const s of group) if (!bad.includes(s)) { s.refused = false; keptOfPartRefusals++; }
      }
    }
  }
  const all = [...sessions.values()].flat();
  const arrivals = all.map((s) => s.at).filter((t) => !Number.isNaN(t));
  // minOf and maxOf loop: a recording of a few hundred thousand requests is past what Math.min(...list) can take.
  const first = arrivals.length ? minOf(arrivals) : undefined;
  const last = arrivals.length ? maxOf(arrivals) : undefined;

  const given = (opts.periodEnds ?? []).map((p) => {
    const t = parseTimestamp(p);
    if (t === null) throw new Error(`"${p}" is not an ISO-8601 time with a timezone`);
    return t;
  });
  // In date order, each once: which period an event belongs to is read from the end before it.
  const ends = given.length ? [...new Set(given)].sort((a, b) => a - b) : first !== undefined && last !== undefined ? monthStarts(first, last) : [];
  const assumed = given.length === 0;

  const tallies = new Map<SendCheckName, Tally>();
  const tally = (check: SendCheckName, s: Sent | null, units?: Decimal | null, note?: string) => {
    const t = tallies.get(check) ?? { events: 0, units: new Decimal(0), back: new Decimal(0), examples: [], extra: 0, latest: 0, byName: new Map<string, Decimal>() };
    t.events++;
    if (units?.isNegative()) t.back = t.back.plus(units.neg()); else if (units) t.units = t.units.plus(units);
    if (units?.isPositive() && s) t.byName.set(s.e.eventName, (t.byName.get(s.e.eventName) ?? new Decimal(0)).plus(units));
    if (s && t.examples.length < 5) t.examples.push(example(s, note));
    tallies.set(check, t);
    return t;
  };

  const grace = meter.lateArrivalGraceSeconds * 1000;
  const dedupe = meter.dedupeWindowHours;

  for (const items of sessions.values()) {
    const reached = items.filter((s) => !s.failed);
    const delivered = reached.filter((s) => !s.refused);

    // When the provider dates an event: by its own time, or, when it has none, by when it arrived.
    const when = (s: Sent): number | null => s.ts ?? (Number.isNaN(s.at) ? null : s.at);
    // A meter that keeps one event per hour or day: the window an event falls in.
    const size = meter.eventTimeWindow === 'hour' ? HOUR : 24 * HOUR;
    const windowOf = (s: Sent): string | null => {
      const t = when(s);
      return t === null ? null : `${s.e.eventName}\u0000${s.e.customer}\u0000${Math.floor(t / size)}`;
    };

    // Identifiers: what the provider holds first, and what was sent under the same one afterwards.
    const held = new Map<string, Sent>();
    const grown = new Map<string, Sent>();
    const repeats = new Map<string, { n: number; s: Sent }>();
    const unsettled = new Map<string, Sent>();
    // Of those, the attempt whose answer leaves open whether the provider took the event, where one did.
    const openAttempt = new Map<string, Sent>();
    // Refused for want of the identifier the provider requires: the same event sent again is refused again, and no
    // identifier ties a later send to it. It never arrived, unless the same usage (customer, event name, quantity
    // and time) is sent later with its identifier and taken: the application put the request right.
    const refusedWithoutId: Sent[] = [];
    for (const s of items) {
      if (!s.hasId) {
        if (s.failed) tally('failed_without_identifier', s);
        else if (s.refused && s.lacksRequiredId) refusedWithoutId.push(s);
        continue;
      }
      const id = s.e.idempotencyKey ?? s.e.id;
      const prior = held.get(id);
      if (s.failed || (s.refused && !prior)) {
        unsettled.set(id, s);
        if (s.open) openAttempt.set(id, s);
        continue;
      }
      const forgotten = prior && dedupe !== null && !Number.isNaN(s.at) && !Number.isNaN(prior.at) && s.at - prior.at > dedupe * HOUR;
      if (!prior || forgotten) {
        if (!s.refused) {
          // The same usage under an identifier the provider no longer remembers: a replay it counts a second time.
          // Another amount is left as a new event: nothing in the log says it is the same usage.
          // Not on a meter that keeps one value: the last value of a period stays what it was, and so does the one
          // event of an hour or day when the replay falls in the same one (window_repeated says so).
          const absorbed = prior !== undefined && (meter.aggregation === 'last' || (Boolean(meter.eventTimeWindow) && windowOf(s) !== null && windowOf(s) === windowOf(prior)));
          if (forgotten && !absorbed && s.e.customer === prior.e.customer && s.q !== null && prior.q !== null && s.q.equals(prior.q)) {
            tally('counted_again', s, s.q, `first sent ${span(s.at - prior.at)} earlier (line ${prior.line})`);
          }
          held.set(id, s); unsettled.delete(id);
        }
        continue;
      }
      const sameUsage = s.e.customer === prior.e.customer && s.q !== null && prior.q !== null && s.q.equals(prior.q);
      if (sameUsage) { repeats.set(id, { n: (repeats.get(id)?.n ?? 0) + 1, s }); continue; }
      if (s.e.customer === prior.e.customer && s.q !== null && prior.q !== null && s.q.greaterThan(prior.q)) {
        const largest = grown.get(id);
        if (!largest || s.q.greaterThan(largest.q!)) grown.set(id, s);
        continue;
      }
      tally('identifier_reused', s, null, `the provider holds ${prior.e.quantity} for ${prior.e.customer} under it (line ${prior.line})`);
    }
    for (const [, r] of repeats) if (r.n >= 3) tally('refused_repeatedly', r.s, null, `sent again ${r.n} times`).extra += r.n;

    for (const s of delivered) {
      if (!s.hasId) tally('no_identifier', null);
      if (s.e.timeAssumed) {
        const t = tally('no_timestamp', null);
        if (ends.some((e) => s.at >= e && s.at < e + HOUR)) t.extra++;
      }
    }

    // A meter that keeps one event per hour or day: the events of each customer's window, in arrival order.
    const windows = new Map<string, Sent[]>();
    if (meter.eventTimeWindow) {
      for (const s of delivered) {
        const k = windowOf(s);
        if (k !== null) windows.set(k, [...(windows.get(k) ?? []), s]);
      }
    }

    // What a send that did not arrive, or came too late, leaves out of the bill. On a meter that adds events up it is
    // what the send carried. On one that keeps the last value (of a period, or of each hour or day), a send is the total
    // so far: the next one to arrive holds it, and where none did, only what it was above the one before it is missing.
    const periodOf = (t: number) => ends.filter((e) => e <= t).length;
    const replaces = meter.aggregation === 'last' || Boolean(meter.eventTimeWindow);
    // Events of which the meter keeps one, in the order that decides which: by their own time, or by arrival in a window.
    const slotOf = (s: Sent): string | null => {
      if (meter.eventTimeWindow) return windowOf(s);
      const t = when(s);
      return t === null ? null : `${s.e.eventName}\u0000${s.e.customer}\u0000${periodOf(t)}`;
    };
    const rank = (s: Sent): number => (meter.eventTimeWindow ? (Number.isNaN(s.at) ? s.line : s.at) : when(s)!);
    const after = (a: Sent, b: Sent) => rank(a) > rank(b) || (rank(a) === rank(b) && a.line > b.line);
    const lastOf = (list: Sent[]) => list.reduce<Sent | undefined>((m, s) => (m === undefined || after(s, m) ? s : m), undefined);
    const slots = new Map<string, Sent[]>();
    if (replaces) {
      for (const s of delivered) {
        const k = slotOf(s);
        if (k !== null) slots.set(k, [...(slots.get(k) ?? []), s]);
      }
    }
    /** The units each of these sends leaves out, beside what `counted` says the meter holds; a send that changes nothing is not in it. */
    const leftOut = (missing: Sent[], counted: (s: Sent) => Sent[]): Map<Sent, Decimal | null> => {
      const out = new Map<Sent, Decimal | null>();
      const open = new Map<string, Sent[]>();
      for (const s of missing) {
        const k = replaces ? slotOf(s) : null;
        if (k === null) { out.set(s, s.q); continue; }
        if (!counted(s).some((o) => after(o, s))) open.set(k, [...(open.get(k) ?? []), s]);
      }
      for (const list of open.values()) {
        const last = lastOf(list)!;
        const was = lastOf(counted(last))?.q ?? new Decimal(0);
        // The last of them holds the others: it alone carries the units. One that says no more than what is already held
        // lacks no usage (a total that falls, and a value that replaces a higher one, are findings of their own).
        if (last.q?.lessThanOrEqualTo(was)) continue;
        for (const s of list) out.set(s, s === last && s.q !== null ? s.q.minus(was) : null);
      }
      return out;
    };
    const holds = (s: Sent) => slots.get(slotOf(s) ?? '') ?? [];
    for (const [id, s] of grown) {
      const before = held.get(id)!;
      const units = replaces ? leftOut([s], holds) : new Map([[s, s.q!.minus(before.q!)]]);
      if (units.has(s)) tally('resend_grew', s, units.get(s) ?? null, `${before.e.quantity} were counted under it (line ${before.line})`);
    }
    const dropped = [...unsettled].filter(([id]) => !held.has(id));
    const never = [...dropped.map(([, s]) => s), ...notSentAgain(refusedWithoutId, items)];
    // What a real provider failed or left unanswered may have been taken all the same: told apart from what was refused.
    const open = new Map(dropped.flatMap(([id, s]) => (openAttempt.has(id) ? [[s, openAttempt.get(id)!] as const] : [])));
    for (const [s, units] of leftOut(never, holds)) {
      const o = open.get(s);
      if (o) tally('failed_not_resent', o, units, o.answered);
      else tally('never_resent', s, units, s.failed ? 'failed' : 'refused');
    }

    // Usage dated in a period that arrived after the period ended.
    // It belongs to one period, the one that ends first after its time: later ends are not asked about it again.
    for (const [i, end] of ends.entries()) {
      const inPeriod = delivered.filter((s) => s.ts !== null && !Number.isNaN(s.at) && s.ts < end && s.at >= end && !(i > 0 && s.ts < ends[i - 1]!));
      const closed = inPeriod.filter((s) => s.at > end + grace);
      // What the invoice was made from: everything there in time for it.
      const onInvoice = (s: Sent) => holds(s).filter((o) => Number.isNaN(o.at) || o.at <= end + grace);
      for (const [s, units] of leftOut(closed, onInvoice)) tally('after_invoice_closed', s, units, `dated ${s.e.timestamp}, ${span(s.at - end)} after the period ended`);
      for (const s of inPeriod) {
        if (s.at > end + grace) continue;
        const t = tally('arrived_in_grace', s, replaces ? null : s.q, `${span(end + grace - s.at)} before the invoice closed`);
        t.latest = Math.max(t.latest, s.at - end);
      }
    }

    // A meter that keeps the last value: a running total that falls starts the count again.
    if (meter.aggregation === 'last') {
      const byCustomer = new Map<string, Sent[]>();
      for (const s of delivered) {
        // An event with no time of its own is dated when it arrives: it has its place in the order all the same.
        if (when(s) === null || s.q === null) continue;
        const k = `${s.e.eventName}\u0000${s.e.customer}`;
        byCustomer.set(k, [...(byCustomer.get(k) ?? []), s]);
      }
      for (const list of byCustomer.values()) {
        list.sort((a, b) => when(a)! - when(b)! || a.line - b.line);
        for (let i = 1; i < list.length; i++) {
          // A total that starts again where a billing period starts is the count beginning anew, as it should.
          const newPeriod = ends.some((e) => when(list[i - 1]!)! < e && when(list[i]!)! >= e);
          if (!newPeriod && list[i]!.q!.lessThan(list[i - 1]!.q!)) tally('total_fell', list[i]!, null, `fell from ${list[i - 1]!.e.quantity} at ${list[i]!.ts === null ? iso(list[i]!.at) : list[i]!.e.timestamp}`);
        }
      }
    }

    // What each window's kept event replaced.
    if (meter.eventTimeWindow) {
      for (const list of windows.values()) {
        const kept = list[list.length - 1]!;
        for (const s of list.slice(0, -1)) {
          const same = s.q !== null && kept.q !== null && s.q.equals(kept.q);
          tally(same ? 'window_repeated' : 'window_replaced', s, same ? null : s.q, `replaced by ${kept.e.quantity} (line ${kept.line})`);
        }
      }
    }
  }

  const delivered = all.filter((s) => !s.failed && !s.refused).length;
  const window = meter.eventTimeWindow ?? 'window';
  /** "40 units", "40 units, and 10 given back": what was used and what was taken back are never netted. */
  const perMeter = (t: Tally) => t.byName.size > 1 && t.byName.size <= 5 && [...t.byName.values()].reduce((a, b) => a.plus(b), new Decimal(0)).equals(t.units);
  const units = (t: Tally, is?: string, are?: string) => {
    const verb = (n: Decimal) => (is ? ` ${n.equals(1) ? is : are}` : '');
    // Units of different meters (requests and bytes) are not added together: each meter's are given apart. Where
    // they cannot be (more than five meters, or a title that names none), the title gives no number at all, since
    // one made of bytes and requests means nothing.
    const several = t.byName.size > 1;
    const used = several && perMeter(t) && !t.unnamed
      ? [...t.byName].sort(([a], [b]) => a.localeCompare(b)).map(([name, n]) => `${fmt(n)} ${n.equals(1) ? 'unit' : 'units'} of ${name}`).join(' and ')
      : several ? `units of ${t.byName.size} meters`
        : `${fmt(t.units)} ${t.units.equals(1) ? 'unit' : 'units'}`;
    const back = `${fmt(t.back)} ${t.back.equals(1) ? 'unit' : 'units'} given back`;
    if (t.back.isZero()) return `${used}${verb(several ? new Decimal(2) : t.units)}`;
    if (t.units.isZero()) return `${back}${verb(t.back)}`;
    return `${used}, and ${back}${are ? `, ${are}` : ''}`;
  };
  const TEXT: Record<SendCheckName, { level: SendCheckLevel; title: (t: Tally) => string; advice: string }> = {
    resend_grew: {
      level: 'problem',
      title: (t) => `${plural(t.events, 'send')} repeated an identifier ${providerWord} already held, carrying more units than the first: ${units(t, 'was', 'were')} not counted`,
      advice: 'The provider keeps the first event under an identifier and refuses the rest, whatever they carry. An application that sends a difference again after it has grown, under the same identifier, loses the growth when it takes "already exists" as delivered. Record what is being sent before sending it; on a retry send that same amount, and send the rest under a new identifier.',
    },
    counted_again: {
      level: 'problem',
      title: (t) => `${plural(t.events, 'event')} ${t.events === 1 ? 'was' : 'were'} sent again with the same usage under an identifier ${providerWord} had already forgotten (more than ${span((dedupe ?? 0) * HOUR)} after the first): ${units(t, 'is', 'are')} counted twice`,
      advice: 'The provider only remembers identifiers for a while, so a replay or backfill after that is counted again. Before sending again, skip events already delivered: keep a record of what was sent, longer than any replay can be late.',
    },
    never_resent: {
      level: 'problem',
      title: (t) => `${plural(t.events, 'event')} failed or ${t.events === 1 ? 'was' : 'were'} refused and never reached ${providerWord} afterwards: ${units(t)}`,
      advice: 'Each was sent, got an error, and its identifier is not in the log again. Keep a failed send until it is accepted, for longer than the provider\'s worst outage, and alert on what is left over.',
    },
    failed_not_resent: {
      level: 'problem',
      title: (t) => `${plural(t.events, 'event')} got a server error or no answer from ${providerWord}, and no later send of ${t.events === 1 ? 'it' : 'them'} was accepted: ${units(t)}, counted only if ${providerWord} took ${t.events === 1 ? 'it' : 'them'} before failing`,
      advice: 'A 5xx or a timeout can come after the provider took the event, so the log does not say whether it was counted. The provider\'s count does: `kirbege assure` compares it with your ledger. Keep a failed send until it is accepted, under the same identifier, for longer than the provider\'s worst outage, and alert on what is left over.',
    },
    after_invoice_closed: {
      level: 'problem',
      title: (t) => `${plural(t.events, 'event')} dated in a billing period reached ${providerWord} more than ${span(grace || 60_000)} after it ended: ${units(t, 'is', 'are')} not on that period's invoice`,
      advice: `By ${providerWord}'s rules as Kirbege models them, a period's invoice is cut ${grace ? `${span(grace)} after` : 'when'} the period ends (set meter.lateArrivalGraceSeconds to your account's). Send usage as it happens, flush queues before the period ends, or lengthen the grace period.`,
    },
    total_fell: {
      level: 'problem',
      title: (t) => `A customer's running total fell ${t.events === 1 ? 'once' : `${t.events} times`}: a meter that keeps the last value bills only what was counted after the fall`,
      advice: 'Start the count again only where the provider starts a new billing period. Subscriptions that renew on the 29th to the 31st are where an application\'s own period and the provider\'s part.',
    },
    window_replaced: {
      level: 'risk',
      title: (t) => `${plural(t.events, 'event')} ${t.events === 1 ? 'was' : 'were'} replaced by a later event with another value in the same ${window} (${fmt(t.units)} units in all): the meter keeps one event per customer and ${window}`,
      advice: `Right when each send is the ${window}'s total so far. If each send is usage of its own, only the last of a ${window} is billed: send one total per ${window}, or remove the time window from the meter.`,
    },
    no_identifier: {
      level: 'risk',
      title: (t) => `${t.events} of ${delivered} events were sent with no identifier`,
      advice: 'Without one, a send repeated after its answer was lost is counted twice, and nothing in the log can show it. Send an identifier made from the usage itself (the customer and the request or the period), the same on every retry.',
    },
    no_timestamp: {
      level: 'risk',
      title: (t) => `${t.events} of ${delivered} events were sent with no time of their own${t.extra ? `; ${t.extra} of them arrived in the hour after a period ended` : ''}`,
      advice: 'The provider dates such an event when it arrives, so usage that waits in a queue or a retry across the end of a period is billed in the next one. Send the time the usage happened as the event\'s timestamp.',
    },
    identifier_reused: {
      level: 'risk',
      title: (t) => `${plural(t.events, 'send')} reused an identifier for other usage (a smaller quantity or another customer): the provider keeps the first and drops ${t.events === 1 ? 'it' : 'them'}`,
      advice: 'Identifiers are unique across the whole account. Make them from what identifies the usage, so that different usage never shares one.',
    },
    refused_repeatedly: {
      level: 'risk',
      title: (t) => `${plural(t.events, 'identifier')} ${t.events === 1 ? 'was' : 'were'} sent again ${t.extra} times after ${providerWord} held ${t.events === 1 ? 'it' : 'them'}, with the same usage`,
      advice: 'The provider answers a repeat with an error ("An event already exists with identifier …" at Stripe). An application that takes that for a failure retries until it gives up, and may then record delivered usage as failed: treat that answer as delivered.',
    },
    arrived_in_grace: {
      level: 'note',
      title: (t) => `${plural(t.events, 'event')} arrived after ${t.events === 1 ? 'its' : 'their'} period ended and before its invoice closed; the latest came ${span(t.latest)} after the end${grace ? `, with ${span(Math.max(0, grace - t.latest))} to spare` : ''}`,
      advice: 'Billed in the right period, by the margin above. A slower run, a retry or a shorter grace period would move them to no invoice.',
    },
    failed_without_identifier: {
      level: 'note',
      title: (t) => `${plural(t.events, 'failed send')} carried no identifier: whether ${t.events === 1 ? 'its' : 'their'} usage was sent again cannot be read from the log`,
      advice: 'An application that sends increases may cover a failed send in the next one. Check with the usage itself: `kirbege assure` compares the log with your ledger.',
    },
    window_repeated: {
      level: 'note',
      title: (t) => `${plural(t.events, 'event')} repeated the value already sent for ${t.events === 1 ? 'its' : 'their'} ${window}: the meter keeps one, so nothing is counted twice`,
      advice: `A second report of a ${window} is a retry the meter absorbs. It keeps the last to arrive: make sure a late report never carries less than the one before it.`,
    },
  };
  const order: SendCheckLevel[] = ['problem', 'risk', 'note'];
  const findings: SendFinding[] = [...tallies.entries()]
    .map(([check, t]) => ({ check, level: TEXT[check].level, title: TEXT[check].title(t), advice: TEXT[check].advice, events: t.events, ...(t.units.isZero() ? {} : { units: fmt(t.units) }), ...(t.byName.size > 1 ? { unitsByEventName: Object.fromEntries([...t.byName].map(([k, v]) => [k, fmt(v)])) } : {}), ...(perMeter(t) ? { titleInTotal: TEXT[check].title({ ...t, unnamed: true }) } : {}), ...(t.back.isZero() ? {} : { unitsGivenBack: fmt(t.back) }), examples: t.examples }))
    .sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level));

  const notChecked: string[] = ['Whether all usage was sent: that needs your own record of what was used (kirbege assure --ledger).'];
  if (failedLines === 0) notChecked.push('Sends that failed and were dropped: the log holds no failed requests. `kirbege record --keep-failed` writes them; a production send log writes them with "outcome":"failed".');
  if (keptOfPartRefusals) notChecked.push(`Whether ${providerWord} kept the rest of a request it refused in part: its documentation does not say. ${plural(keptOfPartRefusals, 'event')} in such requests ${keptOfPartRefusals === 1 ? 'is' : 'are'} read as kept, and only the events its rules refuse as refused.`);
  if (assumed && ends.length) notChecked.push(`Your billing periods: none was given, so calendar months in UTC were taken (${ends.map(iso).join(', ')}). Pass --period-end for each real one.`);
  if (ends.length === 0) notChecked.push('Arrivals after a period ended: the log does not cross the end of a calendar month, and no --period-end was given.');
  if (meter.aggregation !== 'last' && !opts.meter?.aggregation) notChecked.push('How the meter adds events up: taken as a sum. For a meter that keeps the last value or one event per hour or day, pass the config (-c) that says so.');

  return {
    source, ...(provider !== undefined ? { provider } : {}), sessions: sessions.size, requests, events: all.length, delivered,
    customers: new Set(all.map((s) => s.e.customer)).size,
    ...(first !== undefined ? { from: iso(first) } : {}), ...(last !== undefined ? { to: iso(last) } : {}),
    periodEnds: ends.map((t) => ({ at: iso(t), assumed })), findings, notChecked,
  };
}

const MARK: Record<SendCheckLevel, string> = { problem: '✗', risk: '!', note: '·' };

export function formatSendCheck(r: SendCheckResult): string {
  const out: string[] = [];
  out.push(`Send log check · ${r.source}${r.provider ? ` · ${r.provider}` : ''}`);
  out.push(`${plural(r.requests, 'request')}, ${plural(r.events, 'event')} (${r.delivered} accepted), ${plural(r.customers, 'customer')}${r.from && r.to ? ` · ${r.from} to ${r.to}` : ''}${r.sessions > 1 ? ` · ${r.sessions} sessions, each checked on its own` : ''}`);
  out.push('');
  const count = (l: SendCheckLevel) => r.findings.filter((f) => f.level === l).length;
  if (r.findings.length === 0) out.push('Nothing found in how the usage was sent.');
  else out.push(`${plural(count('problem'), 'problem')}, ${plural(count('risk'), 'risk')}, ${plural(count('note'), 'note')}. Problems are usage the provider did not count, or counted twice, by its answer in the log or by its rules as Kirbege models them, and usage whose send failed and was not repeated; nothing here is a measured loss.`);
  for (const f of r.findings) {
    out.push('');
    out.push(`${MARK[f.level]} ${f.title}`);
    out.push(`  → ${f.advice}`);
    for (const e of f.examples) out.push(`    ${e}`);
    if (f.events > f.examples.length && f.examples.length) out.push(`    … and ${f.events - f.examples.length} more`);
  }
  out.push('');
  out.push('Not checked:');
  for (const n of r.notChecked) out.push(`  - ${n}`);
  return `${out.join('\n')}\n`;
}
