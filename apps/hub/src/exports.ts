/**
 * What every file the hub hands out says about itself: when it was made, for which organization and project, from
 * what and over what scope, and that it is diagnostic (core notice.ts). A file forwarded to someone who never saw
 * the hub must not read like an accounting statement.
 *
 * CSV: "#" lines before the header row. A tool that cannot skip comment lines gets the bare table with ?preamble=0.
 */
import type { Context } from 'hono';
import { csvPreamble } from '@kirbege/core';

export interface ExportScope {
  orgId: string;
  project: { name: string; slug: string };
  generatedAt: Date;
  /** What the file covers: the filters or period applied, and anything left out. */
  scope: string[];
}

export function scopeLines(s: ExportScope): string[] {
  return [
    `Organization ${s.orgId}, project ${s.project.name} (${s.project.slug})`,
    'Source: the reports uploaded to this project; each run lists its own sources, period and what it did not check',
    ...s.scope,
  ];
}

/** The CSV with its preamble, unless the request asked for the bare table (?preamble=0). */
export function csvWithPreamble(c: Context, csv: string, s: ExportScope): string {
  if (c.req.query('preamble') === '0') return csv;
  return csvPreamble({ generatedAt: s.generatedAt.toISOString(), scope: scopeLines(s) }) + csv;
}
