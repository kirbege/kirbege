/**
 * Files an app writes a month at a time: `logs/ledger-{month}.jsonl`, named by the UTC month of each record
 * (@kirbege/recorder). A period that crosses a month's end (15 January to 15 February, a month in a time zone) is in
 * more than one of them, and a month that was not read would be usage that was never recorded.
 */
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { ConfigError } from '@kirbege/core';

const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);
const next = (month: string) => { const [y, m] = month.split('-').map(Number); return monthOf(Date.UTC(y!, m!, 1)); };

/**
 * The files `path` stands for over a period: itself when it has no `{month}`, else one per UTC month the period
 * touches, the months that have begun. A missing one is refused when there are others: read without it, its records
 * would count as none. `sends`: a send log is named by when an event was sent, so the following month's file, where
 * there is one, holds the period's last sends and the retries after it.
 */
export function monthlyFiles(path: string, period: { start: string; end: string }, now: Date, opts: { option: string; sends?: boolean }): string[] {
  if (!path.includes('{month}')) return [path];
  const of = (month: string) => path.replace('{month}', month);
  const end = Date.parse(period.end);
  const first = monthOf(Date.parse(period.start));
  const months = [first];
  for (let m = next(first); Date.parse(`${m}-01T00:00:00Z`) < Math.min(end, now.getTime()); m = next(m)) months.push(m);
  const files = months.map(of);
  const missing = files.length > 1 ? files.filter((f) => !existsSync(f)) : [];
  if (missing.length > 0) {
    throw new ConfigError(`${missing.join(' and ')} not found. The period ${period.start} to ${period.end} touches ${months.length} months (UTC), each in a file of its own, and without ${missing.length === 1 ? 'this one' : 'these'} what it holds would read as nothing recorded. If nothing was written that month, name the file that does exist with ${opts.option}`);
  }
  const after = of(next(months.at(-1)!));
  return opts.sends && existsSync(after) ? [...files, after] : files;
}

/** The files' names for a report, never their paths. */
export const fileNames = (files: readonly string[]): string => files.map((f) => basename(f)).join(' and ');
