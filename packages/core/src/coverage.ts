/**
 * Control coverage: which links of the billing chain a run actually checked.
 *
 *   recorded → sent       your records against the send log (event by event, or in totals only)
 *   sent → counted        against the provider's own count (or only Kirbege's prediction of it)
 *   counted → invoiced    against the invoices
 *   before the close      the invoice's close time is known, so deadlines are real
 *
 * A clean report with one link checked says much less than a clean report with four. Read from the report
 * alone, so the CLI and the hub (from a stored run) always agree. No score is computed with fractions: the
 * coverage is a count of links checked and a count checked only in part.
 */
import type { AssuranceReport } from './assurance.js';

export type CoverageKey = 'sent' | 'counted' | 'invoiced' | 'close';
export type CoverageState = 'checked' | 'partial' | 'not_checked';

export interface CoverageCheck {
  key: CoverageKey;
  label: string;
  state: CoverageState;
  /** What was compared, or what is missing and what it would catch. */
  detail: string;
}

export interface Coverage {
  checks: CoverageCheck[];
  checked: number;
  partial: number;
  of: number;
}

export const COVERAGE_LABEL: Record<CoverageKey, string> = {
  sent: 'Recorded → sent',
  counted: 'Sent → counted by the provider',
  invoiced: 'Counted → invoiced',
  close: 'Before the invoice closes',
};

type Source = Pick<AssuranceReport, 'sources' | 'compared' | 'customers' | 'close'>;

export function coverageOf(r: Source): Coverage {
  const compared = r.compared ?? [];
  const billedFrom = new Set(r.customers.map((c) => c.billedSource));
  const check = (key: CoverageKey, state: CoverageState, detail: string): CoverageCheck => ({ key, label: COVERAGE_LABEL[key], state, detail });
  const checks: CoverageCheck[] = [
    r.sources.submitted
      ? compared.some((c) => c.includes('event by event'))
        ? check('sent', 'checked', `every record matched to what was sent (${r.sources.submitted})`)
        : check('sent', 'partial', `${r.sources.submitted} compared in totals only: no identifiers in common with your records`)
      : check('sent', 'not_checked', 'no send log: usage that never reached the provider looks the same as usage the provider lost'),
    billedFrom.has('provider')
      ? check('counted', 'checked', r.sources.billed ?? 'the provider\'s own totals')
      : billedFrom.has('model')
        ? check('counted', 'partial', 'predicted from the send log with Kirbege\'s model of the provider, not read from the provider: drops stay potential')
        : billedFrom.has('invoice')
          ? check('counted', 'partial', 'taken from the invoices\' usage lines, not the provider\'s meter')
          : check('counted', 'not_checked', 'the provider\'s count was not read'),
    r.sources.invoices
      ? check('invoiced', 'checked', `quantities, prices and base fees on ${r.sources.invoices}`)
      : check('invoiced', 'not_checked', 'no invoices: wrong prices and usage the provider counted but did not bill are not caught'),
    r.close
      ? check('close', 'checked', `closes ${r.close.closesAt.slice(0, 16).replace('T', ' ')} UTC${r.close.provider ? ` (${r.close.provider})` : ''}`)
      : check('close', 'not_checked', 'the invoice\'s close time is unknown, so no finding has a deadline to fix it the normal way'),
  ];
  return {
    checks,
    checked: checks.filter((c) => c.state === 'checked').length,
    partial: checks.filter((c) => c.state === 'partial').length,
    of: checks.length,
  };
}

/** "3 of 4 links checked, 1 in part". */
export function coverageSummary(c: Coverage): string {
  return `${c.checked} of ${c.of} links checked${c.partial ? `, ${c.partial} in part` : ''}`;
}

export function formatCoverage(c: Coverage, md = false): string[] {
  const mark: Record<CoverageState, string> = md
    ? { checked: '✓', partial: '◐', not_checked: '✗' }
    : { checked: '[x]', partial: '[~]', not_checked: '[ ]' };
  if (md) return [`**Chain coverage: ${coverageSummary(c)}**`, '', ...c.checks.map((k) => `- ${mark[k.state]} ${k.label}: ${k.detail}`), ''];
  return [`Chain coverage: ${coverageSummary(c)}`, ...c.checks.map((k) => `  ${mark[k.state]} ${k.label}: ${k.detail}`)];
}
