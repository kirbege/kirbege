// Renders /docs/leakage-scenarios/ at build time from the engine's own cause table
// (packages/core/src/causes.ts): every way Kirbege knows a bill goes wrong, and what it tells you to do.
// The page is "Billing error scenarios"; its address keeps the old name, because the site has no redirects.
import { CAUSES, DROPPED_CAUSES, type CauseInfo } from '@kirbege/core/browser';
import { esc } from './escape.js';

export const LEAKAGE_MARKER = '<!-- leakage-scenarios -->';

/**
 * By what the customer ends up paying, over-billing first. Every cause is in exactly one group (tested). A cause
 * that can go either way (a wrong quantity, a wrong price) is in the group of its own.
 */
export const LEAKAGE_GROUPS: { id: string; title: string; where: string; causes: string[] }[] = [
  {
    id: 'over-billed', title: 'A customer billed for more than they used', where: 'what the provider counted, and the invoice',
    causes: ['retry_new_identifier', 'resent_after_window', 'sent_ahead_of_usage', 'billed_non_billable', 'non_billable_counted', 'provider_excess', 'not_in_ledger', 'duplicate_invoice', 'credit_not_applied', 'credit_held_back', 'one_off_charge'],
  },
  {
    id: 'either-way', title: 'The wrong amount, customer or price, either way', where: 'what was sent, and the invoice',
    causes: ['wrong_quantity', 'wrong_value', 'wrong_customer', 'invoice_quantity', 'usage_price', 'minimum', 'base_fee', 'wrong_discount', 'commitment_shortfall', 'credit_note'],
  },
  { id: 'never-reached', title: 'Usage that never reached the provider', where: 'your app → the provider', causes: ['never_sent', 'not_yet_sent', 'unmapped_customer', 'usage_stopped'] },
  {
    id: 'not-counted', title: 'Usage the provider received but would not count', where: 'the provider\'s ingest rules',
    causes: ['dropped:duplicate', 'dropped:superseded', 'shared_identifier', 'resend_grew', 'dropped:rejected:too_old', 'dropped:rejected:too_far_in_future', 'dropped:late', 'dropped:outside_period', 'provider_shortfall', 'total_reset'],
  },
  {
    id: 'not-invoiced', title: 'Usage counted and never invoiced', where: 'the invoice',
    causes: ['missing_invoice', 'late_not_invoiced', 'late_units_not_invoiced', 'usage_after_billing_ended', 'meter_not_billed', 'unbilled_overage', 'credit_overapplied', 'unpriced_value'],
  },
  { id: 'another-period', title: 'Usage billed in another period', where: 'the period\'s edges', causes: ['billed_next_period', 'billed_from_previous_period', 'period_tail', 'period_head'] },
  {
    id: 'not-comparable', title: 'Differences that are not billing errors yet', where: 'the inputs, before anything is concluded',
    causes: ['systematic_difference', 'count_disagrees', 'unexplained', 'identifier_mismatch', 'ledger_duplicate', 'provider_unread', 'other_customer_id', 'other_period_invoice', 'currency', 'rounding'],
  },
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
