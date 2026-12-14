/**
 * Billing periods from short names, so a scheduled run can say `--period last-month` instead of two exact
 * timestamps. All periods are in UTC, start inclusive, end exclusive. A Stripe subscription that renews at another
 * time of day than midnight has periods that do not line up with calendar months: give its exact range instead.
 */
import { ConfigError } from './config.js';
import { parseTimestamp } from './meter.js';
import { isoTime } from './time.js';

const iso = isoTime;
const monthStart = (y: number, m: number) => Date.UTC(y, m, 1);

/**
 * `closing` is the month whose invoice closes next: last month while its invoice is still open (within
 * `graceSeconds` of the month's end), this month after. A run scheduled every hour with `--period closing` checks
 * each month until its invoice closes, then moves on.
 */
export function resolvePeriod(spec: string, now: Date = new Date(), opts: { graceSeconds?: number } = {}): { start: string; end: string } {
  const s = spec.trim();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  if (s === 'closing') {
    const inGrace = now.getTime() < monthStart(y, m) + (opts.graceSeconds ?? 0) * 1000;
    return inGrace ? { start: iso(monthStart(y, m - 1)), end: iso(monthStart(y, m)) } : { start: iso(monthStart(y, m)), end: iso(monthStart(y, m + 1)) };
  }
  if (s === 'last-month') return { start: iso(monthStart(y, m - 1)), end: iso(monthStart(y, m)) };
  if (s === 'this-month') return { start: iso(monthStart(y, m)), end: iso(monthStart(y, m + 1)) };
  if (s === 'yesterday' || s === 'today') {
    const day = Date.UTC(y, m, now.getUTCDate()) - (s === 'yesterday' ? 86_400_000 : 0);
    return { start: iso(day), end: iso(day + 86_400_000) };
  }
  let match = /^(\d{4})-(\d{2})$/.exec(s);
  if (match) {
    const mm = Number(match[2]) - 1;
    if (mm < 0 || mm > 11) throw new ConfigError(`period "${spec}": no such month`);
    return { start: iso(monthStart(Number(match[1]), mm)), end: iso(monthStart(Number(match[1]), mm + 1)) };
  }
  match = /^(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (match) {
    const start = parseTimestamp(`${match[1]}T00:00:00Z`);
    if (start === null) throw new ConfigError(`period "${spec}": no such day`);
    return { start: iso(start), end: iso(start + 86_400_000) };
  }
  const range = s.split('..');
  if (range.length === 2) {
    const [a, b] = range.map((x) => x.trim()).map((x) => (/^\d{4}-\d{2}-\d{2}$/.test(x) ? `${x}T00:00:00Z` : x));
    const start = parseTimestamp(a!);
    const end = parseTimestamp(b!);
    if (start === null || end === null) throw new ConfigError(`period "${spec}": both ends must be dates (2026-01-01) or ISO-8601 times with a timezone`);
    if (end <= start) throw new ConfigError(`period "${spec}": the end must be after the start`);
    return { start: iso(start), end: iso(end) };
  }
  throw new ConfigError(`period "${spec}" is not one of: closing, last-month, this-month, yesterday, today, 2026-01, 2026-01-15, or a range 2026-01-01..2026-02-01`);
}
