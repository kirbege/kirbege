// Renders /docs/leakage-scenarios/ at build time from the engine's own cause table
// (packages/core/src/causes.ts): every way Kirbege knows revenue leaks, and what it tells you to do.
import { CAUSES, DROPPED_CAUSES, type CauseInfo } from '@kirbege/core/browser';
import { esc } from './escape.js';

export const LEAKAGE_MARKER = '<!-- leakage-scenarios -->';

/** Where in the chain each cause happens. Every cause is in exactly one group (tested). */
export const LEAKAGE_GROUPS: { id: string; title: string; where: string; causes: string[] }[] = [
  { id: 'never-reached', title: 'Usage that never reached the provider', where: 'your app → the provider', causes: ['never_sent', 'not_yet_sent', 'unmapped_customer', 'usage_stopped'] },
  {
    id: 'not-counted', title: 'Usage the provider received but would not count', where: 'the provider\'s ingest rules',
    causes: ['dropped:duplicate', 'dropped:superseded', 'shared_identifier', 'resend_grew', 'dropped:rejected:too_old', 'dropped:rejected:too_far_in_future', 'dropped:late', 'dropped:outside_period'],
  },
  {
    id: 'counted-wrongly', title: 'Usage counted wrongly', where: 'what the provider counted',
    causes: ['retry_new_identifier', 'resent_after_window', 'wrong_quantity', 'wrong_customer', 'not_in_ledger', 'billed_non_billable', 'provider_shortfall', 'total_reset', 'billed_next_period', 'billed_from_previous_period', 'period_tail', 'period_head', 'unexplained', 'identifier_mismatch', 'ledger_duplicate', 'provider_unread'],
  },
  { id: 'invoiced-wrongly', title: 'Usage invoiced wrongly', where: 'the invoice', causes: ['missing_invoice', 'late_not_invoiced', 'late_units_not_invoiced', 'invoice_quantity', 'usage_price', 'unbilled_overage', 'minimum', 'base_fee', 'wrong_discount', 'credit_overapplied', 'credit_not_applied', 'currency', 'rounding', 'duplicate_invoice', 'one_off_charge', 'credit_note', 'commitment_shortfall'] },
];

export const causeFor = (key: string): CauseInfo => (key.startsWith('dropped:') ? DROPPED_CAUSES[key.slice('dropped:'.length)]! : CAUSES[key]!);

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const code = (s: string) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');

/** One section per place in the chain: a heading the page's own navigation lists, then what happens and what to do. */
export function renderLeakageScenarios(): string {
  return LEAKAGE_GROUPS.map((g) => `
      <h2 id="${g.id}">${esc(g.title)}</h2>
      <p class="where">Where it happens: ${esc(g.where)}.</p>
      <dl class="defs">${g.causes.map((k) => {
        const c = causeFor(k);
        return `<div><dt>${esc(sentence(c.label))}</dt><dd>${code(c.advice)}</dd></div>`;
      }).join('')}</dl>`).join('');
}
