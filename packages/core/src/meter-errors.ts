/**
 * Stripe's meter error reports, as an input: events Stripe received and refused.
 *
 * Stripe's v2 meter event stream validates events after accepting the request (POST /v1/billing/meter_events checks
 * at once and answers 400/404: record that in the send log as outcome "rejected"). Invalid ones are reported through two
 * thin events (Workbench event destinations): `v1.billing.meter.error_report_triggered` (a meter has invalid
 * events) and `v1.billing.meter.no_meter_found` (no meter for the event name). Fetched in full, an event's `data`
 * holds an error count, the error types, a few SAMPLE errors with the request's identifier, and the validation
 * window. Samples are not every event: for the complete list, Stripe's Sigma and Data Pipeline (paid) have a
 * table of invalid events, which can be exported as CSV with an identifier and an error code column.
 *
 * Basis: Stripe's documentation, and a real report read in a Stripe sandbox on 2026-12-03 (an unknown customer sent
 * through the v2 stream; listed with GET /v2/core/events?object_id=<meter>, reported about 2 minutes later; layout as
 * documented, sample request carried `identifier` only). The CSV export is still unchecked. The parser is lenient
 * about where fields sit and says what it skipped.
 *
 * What Kirbege does with them: an event in your send log whose identifier Stripe reported as invalid is marked
 * rejected, with Stripe's code and message, instead of Kirbege's prediction. Reconciliation then reports it as
 * sent but not counted, with Stripe's own report as the evidence. Only events received by the end of the report's
 * validation window are marked, so an event corrected and resent later under the same identifier is not.
 */
import type { SubmittedEvent } from './assurance.js';
import { splitCsvLine } from './reconcile.js';

export interface MeterRejection {
  /** The meter event's identifier, when the sample or export gives it. */
  identifier: string | null;
  code: string;
  message: string;
  /** End of the validation window the error was reported for (ISO), when known. */
  reportedUpTo?: string;
  meter?: string;
}

export interface MeterErrorReport {
  source: string;
  /** Error reports read (events), or 0 for a CSV export. */
  reports: number;
  /** Invalid events Stripe counted, by error code (from error_count; samples are fewer). */
  byCode: Record<string, number>;
  total: number;
  /** The rejections with an identifier: what can be matched to the send log. */
  rejections: MeterRejection[];
  /** Earliest and latest validation window covered, when the reports carry one. */
  window?: { start: string; end: string };
  /** Entries that were not error reports, or had no usable fields. */
  skipped: number;
}

/** What each documented error code means, and what to do. */
export const STRIPE_METER_ERROR_CODES: Record<string, { label: string; advice: string }> = {
  meter_event_customer_not_found: { label: 'the customer does not exist in Stripe', advice: 'The event names a Stripe customer ID that Stripe does not know (deleted, test vs live, or another account). Check the customer mapping, then resend with the right ID.' },
  meter_event_no_customer_defined: { label: 'the event has no customer', advice: 'The payload is missing the meter\'s customer key (stripe_customer_id by default). Fix the event builder and resend.' },
  meter_event_dimension_count_too_high: { label: 'the event has too many dimensions', advice: 'Stripe limits how many dimension keys an event can carry. Drop the extra payload keys and resend.' },
  archived_meter: { label: 'the meter is archived', advice: 'Usage was sent to an archived meter. Send it to the active meter, or reactivate the meter, then resend.' },
  timestamp_too_far_in_past: { label: 'the event is too old', advice: 'Stripe only accepts events up to 35 days old. Send usage as it happens; once too old, it can only be billed by hand.' },
  timestamp_in_future: { label: 'the event is dated in the future', advice: 'Check clocks and time zones where events are built: timestamps must be UTC and not ahead of Stripe\'s clock.' },
  meter_event_value_not_found: { label: 'the event has no value', advice: 'The payload is missing the meter\'s value key (value by default). Fix the event builder and resend.' },
  meter_event_invalid_value: { label: 'the event\'s value is invalid', advice: 'The value must be a whole number in the meter\'s accepted range. Fix how the quantity is written and resend.' },
  no_meter: { label: 'no meter matches the event name', advice: 'The event_name has no active meter. Check the name against the meter\'s event name, then resend.' },
};

const ERROR_TYPES = new Set(['v1.billing.meter.error_report_triggered', 'v1.billing.meter.no_meter_found']);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);

/** Parses error reports (JSON, an array, `{ data: [...] }` or JSON Lines) or a CSV export of invalid events. */
export function parseStripeMeterErrors(text: string, source = 'meter errors'): MeterErrorReport {
  const out: MeterErrorReport = { source, reports: 0, byCode: {}, total: 0, rejections: [], skipped: 0 };
  const trimmed = text.trim();
  if (trimmed === '') return out;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let items: unknown[];
    try {
      const v = JSON.parse(trimmed) as unknown;
      items = Array.isArray(v) ? v : isObj(v) && Array.isArray(v.data) && !isObj(v.reason) ? v.data : [v];
    } catch {
      items = trimmed.split('\n').filter((l) => l.trim() !== '').map((l, i) => {
        try { return JSON.parse(l) as unknown; } catch { throw new Error(`${source}: line ${i + 1} is not JSON`); }
      });
    }
    for (const item of items) readReport(item, out);
    return out;
  }
  readCsv(trimmed, out);
  return out;
}

function readReport(item: unknown, out: MeterErrorReport) {
  if (!isObj(item)) { out.skipped++; return; }
  // A webhook delivery wraps the event; a fetched event is the event itself.
  const ev = isObj(item.event) ? item.event : item;
  const type = str(ev.type);
  if (type && !ERROR_TYPES.has(type)) { out.skipped++; return; }
  const data = isObj(ev.data) ? ev.data : null;
  const reason = data && isObj(data.reason) ? data.reason : null;
  if (!reason) { out.skipped++; return; }
  out.reports++;
  const related = isObj(ev.related_object) ? ev.related_object : null;
  const meter = str(related?.id);
  const start = str(data!.validation_start), end = str(data!.validation_end);
  if (start && end) {
    out.window = { start: !out.window || start < out.window.start ? start : out.window.start, end: !out.window || end > out.window.end ? end : out.window.end };
  }
  const types = Array.isArray(reason.error_types) ? reason.error_types : [];
  let counted = 0;
  for (const t of types) {
    if (!isObj(t)) continue;
    const code = str(t.code) ?? (type === 'v1.billing.meter.no_meter_found' ? 'no_meter' : 'unknown');
    const n = int(t.error_count) ?? (Array.isArray(t.sample_errors) ? t.sample_errors.length : 0);
    out.byCode[code] = (out.byCode[code] ?? 0) + n;
    counted += n;
    for (const s of Array.isArray(t.sample_errors) ? t.sample_errors : []) {
      if (!isObj(s)) continue;
      const req = isObj(s.request) ? s.request : null;
      const identifier = str(req?.identifier) ?? null;
      out.rejections.push({ identifier, code, message: str(s.error_message) ?? '', ...(end ? { reportedUpTo: end } : {}), ...(meter ? { meter } : {}) });
    }
  }
  // A report whose types do not add up to its error count: keep the count Stripe states.
  const stated = int(reason.error_count);
  if (stated !== undefined && stated > counted) {
    out.byCode.unknown = (out.byCode.unknown ?? 0) + (stated - counted);
    counted = stated;
  }
  out.total += counted;
}

/** A CSV with a header: an identifier column and an error code column (any of the usual names), optional message. */
function readCsv(text: string, out: MeterErrorReport) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const head = splitCsvLine(lines[0]!).map((h) => h.toLowerCase());
  const col = (...names: string[]) => head.findIndex((h) => names.includes(h));
  const id = col('identifier', 'event_identifier', 'meter_event_identifier', 'id');
  const code = col('error_code', 'code', 'error_type');
  const msg = col('error_message', 'message');
  if (code < 0) throw new Error(`${out.source}: no error code column (error_code or code)`);
  for (const line of lines.slice(1)) {
    const cells = splitCsvLine(line);
    const c = cells[code];
    if (!c) { out.skipped++; continue; }
    out.byCode[c] = (out.byCode[c] ?? 0) + 1;
    out.total++;
    out.rejections.push({ identifier: (id >= 0 ? cells[id] : '') || null, code: c, message: msg >= 0 ? cells[msg] ?? '' : '' });
  }
}

export interface RejectionMatch {
  submitted: SubmittedEvent[];
  /** Send-log events marked rejected because Stripe reported their identifier. */
  matched: number;
  /** Reported identifiers with no event in the send log (sent outside it, or another period). */
  unmatched: string[];
}

/**
 * Marks send-log events Stripe reported as invalid. Only events received up to the report's validation window
 * end are marked: a later event with the same identifier is a resend, and Stripe may have accepted it. A list that gives
 * no time (a CSV of invalid events) marks as many sends of an identifier as it lists, the first to arrive first.
 */
export function applyMeterRejections(submitted: readonly SubmittedEvent[], report: MeterErrorReport): RejectionMatch {
  const byId = new Map<string, MeterRejection>();
  const untimed = new Map<string, number>();
  for (const r of report.rejections) {
    if (!r.identifier) continue;
    byId.set(r.identifier, r);
    if (!r.reportedUpTo) untimed.set(r.identifier, (untimed.get(r.identifier) ?? 0) + 1);
  }
  const arrivedAt = (e: SubmittedEvent) => Date.parse(e.receivedAt ?? e.timestamp);
  const listed = new Set<SubmittedEvent>();
  for (const e of submitted.filter((x) => untimed.has(x.id)).sort((a, b) => arrivedAt(a) - arrivedAt(b))) {
    const left = untimed.get(e.id)!;
    if (left > 0) { listed.add(e); untimed.set(e.id, left - 1); }
  }
  const seen = new Set<string>();
  let matched = 0;
  const out = submitted.map((e) => {
    const r = byId.get(e.id);
    if (!r) return e;
    seen.add(e.id);
    if (r.reportedUpTo ? arrivedAt(e) > Date.parse(r.reportedUpTo) : !listed.has(e)) return e;
    matched++;
    const what = STRIPE_METER_ERROR_CODES[r.code]?.label ?? r.code;
    return { ...e, status: 'rejected' as const, reason: `stripe:${r.code}`, message: `Stripe's meter error report: ${what}${r.message ? ` ("${r.message}")` : ''}`, reportedBy: report.source };
  });
  return { submitted: out, matched, unmatched: [...byId.keys()].filter((id) => !seen.has(id)) };
}

/** Lines for the report: what Stripe rejected, what matched, and what samples cannot show. */
export function meterRejectionNotes(report: MeterErrorReport, match: RejectionMatch | null): { compared: string; warnings: string[] } {
  const codes = Object.entries(report.byCode).sort((a, b) => b[1] - a[1]).map(([c, n]) => `${n} ${STRIPE_METER_ERROR_CODES[c]?.label ?? c}`);
  const warnings: string[] = [];
  if (report.total > 0) warnings.push(`Stripe reported ${report.total} invalid meter ${report.total === 1 ? 'event' : 'events'}${report.window ? ` between ${report.window.start} and ${report.window.end}` : ''}: ${codes.join('; ')}.`);
  const withId = report.rejections.filter((r) => r.identifier).length;
  if (report.reports > 0 && withId < report.total) warnings.push(`Stripe's error reports carry samples: ${withId} of ${report.total} invalid events have an identifier Kirbege can match. For every one, export the invalid events table from Stripe Sigma or Data Pipeline as CSV (identifier, error_code).`);
  if (match?.unmatched.length) warnings.push(`${match.unmatched.length} reported ${match.unmatched.length === 1 ? 'identifier is' : 'identifiers are'} not in the send log for this period (${match.unmatched.slice(0, 5).join(', ')}${match.unmatched.length > 5 ? ', ...' : ''}).`);
  if (!match && withId > 0) warnings.push('Without a send log (--recording), rejected events cannot be matched to your records.');
  if (report.skipped) warnings.push(`${report.skipped} ${report.skipped === 1 ? 'entry' : 'entries'} in ${report.source} ${report.skipped === 1 ? 'was' : 'were'} not a meter error report and ${report.skipped === 1 ? 'was' : 'were'} skipped.`);
  const compared = `Stripe's meter error reports (${report.total} invalid ${report.total === 1 ? 'event' : 'events'}${match ? `, ${match.matched} matched to what you sent` : ''})`;
  return { compared, warnings };
}
