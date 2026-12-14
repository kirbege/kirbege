/**
 * How to get the money back, and by when. A finding says what is wrong; finance needs to know whether it can
 * still be billed the normal way (send the usage again before the invoice closes) or only by hand (an invoice
 * item, a credit), and the deadline for the cheap path.
 *
 * Deadlines come from the provider's rules (the meter): an event can be sent until it is too old
 * (maxEventAgeDays after it happened) and until its period's invoice closes (period end + grace). A duplicate can
 * be cancelled only within the provider's cancellation window after it was received (Stripe: 24 hours); Orb has
 * no such window, and lets an event be deprecated until its period is invoiced.
 *
 * Where the provider has a tool of its own for the case (native-fixes.ts), the advice names it.
 */
import { providerName } from './labels.js';
import { closedInvoiceNote, ORB_DEFAULT_GRACE_HOURS } from './native-fixes.js';
import { isoSeconds } from './time.js';

export type RecoveryAction = 'resend' | 'cancel' | 'invoice_item' | 'credit' | 'fix_setup' | 'investigate' | 'none';

export interface Recovery {
  action: RecoveryAction;
  /** One or two sentences: what to do. */
  text: string;
  /** The last moment the cheap path works (ISO), when there is one. */
  deadline?: string;
  /** The event identifier to resend or cancel, for the corrections pack. */
  identifier?: string;
}

export interface RecoveryRules {
  /** stripe, metronome, lago, orb; words only. */
  provider?: string;
  maxEventAgeDays: number;
  cancelWindowHours: number | null;
  lateArrivalGraceSeconds: number;
  /** What the provider does with events that arrive after the invoice closed (meter.ts LateEvents). */
  lateEvents?: 'not_counted' | 'counted_not_billed' | 'billed_next_period';
}

export interface RecoveryContext {
  now: number;
  periodEnd: number;
  rules?: RecoveryRules;
  /** The usage event's time, for event-level findings. */
  eventTime?: number;
  /** The period's usage is already on a finalized invoice: usage sent or corrected now is not billed on it. */
  invoiceClosed?: boolean;
  /** When the provider received it (duplicates). */
  receivedAt?: number;
  /** The identifier, for wording. */
  identifier?: string;
  customer: string;
  /** "$100.00"-style amount, or null when not priced. */
  amount: string | null;
  amountMinor: number | null;
  /** Priced, and less than the smallest unit of the currency on its own: not "no money". */
  belowMinorUnit?: boolean;
  unitsText: string | null;
}

const iso = isoSeconds;
const day = (ms: number) => iso(ms).replace('T', ' ').replace(/:\d\dZ$/, ' UTC');
const byHand = (p?: string) => (p === 'stripe' ? 'an invoice item' : p === 'metronome' ? 'a one-off charge (or a credit grant in reverse)' : 'a one-off charge');

/** The provider's own way to correct a finalized invoice, as a sentence after the advice; empty when none is known. */
const closedNote = (p: string | undefined, direction: 'under' | 'over') => { const n = closedInvoiceNote(p, direction); return n ? ` ${n}` : ''; };

const UNDER = new Set(['never_sent', 'not_yet_sent', 'shared_identifier', 'resend_grew', 'provider_shortfall', 'wrong_quantity', 'wrong_customer', 'unmapped_customer']);

export function recoveryFor(cause: string, ctx: RecoveryContext): Recovery {
  const P = providerName(ctx.rules?.provider);
  const amount = ctx.amount ?? 'the amount';
  if (cause === 'identifier_mismatch') return { action: 'none', text: 'Nothing to recover: it was billed. Fix how retries build identifiers, so the next lost response does not bill twice.' };
  if (cause === 'missing_invoice') return { action: 'fix_setup', text: `Check the subscription of ${ctx.customer} in ${P}: if the invoice should exist, issue it.` };
  if (cause === 'duplicate_invoice') return { action: 'credit', text: `Void or credit the duplicate invoice for ${ctx.customer} (${(ctx.amount ?? 'the amount').replace(/^[−-]/, '')}), and find what issued it twice.` };
  if (cause === 'commitment_shortfall') return { action: 'invoice_item', text: `Check the commitment's true-up for ${ctx.customer}: the difference is ${(ctx.amount ?? 'the amount').replace(/^[−-]/, '')}. If too little was billed, bill the rest by hand; if too much, credit it.` };
  if (cause === 'credit_note') return { action: 'investigate', text: `Find out why ${ctx.customer} was credited ${(ctx.amount ?? 'this amount').replace(/^[−-]/, '')} after the invoice. If it corrects an over-billing in this report, mark that finding resolved; if not, find out who issued it and why.` };
  if (cause === 'one_off_charge') return { action: 'investigate', text: `Check that ${ctx.customer} agreed to this charge (${(ctx.amount ?? 'the amount').replace(/^[−-]/, '')}). If not, credit it and find what added it; if it was agreed, nothing to do.` };
  if (cause === 'currency') return { action: 'fix_setup', text: 'Align the plan\'s currency with the customer\'s price, then reconcile again.' };
  if (cause === 'billed_next_period' || cause === 'period_tail') return { action: 'investigate', text: `Do not bill it by hand yet: ${cause === 'billed_next_period' ? `${P} bills it on the next period's invoice` : `if it was sent after the period ended, ${P} bills it on the next period's invoice`}, and a charge added now would bill it twice. Check the next period's report for the same ${ctx.unitsText ?? 'units'}. Bill ${amount} by hand only if ${ctx.customer} has no next invoice (a cancellation) or its terms differ.` };
  if (cause === 'billed_from_previous_period' || cause === 'period_head') return { action: 'none', text: `Nothing to credit: this is usage from the end of the period before, billed a period late. Check only if ${ctx.customer}'s terms changed between the two periods.` };
  if (cause === 'total_reset') return { action: 'investigate', text: `Check ${P} for what it billed ${ctx.customer} in this period. If it billed the lower total, bill the difference by hand (${(ctx.amount ?? 'the amount').replace(/^[−-]/, '')}), and make the application start its count where the provider starts the period.` };
  if (cause === 'unexplained' || cause === 'not_in_ledger' || cause === 'ledger_duplicate' || cause === 'provider_unread' || cause === 'rounding') return { action: 'investigate', text: 'Investigate before acting: find out whether your records or the provider are right, then credit or bill the difference.' };
  if (ctx.amountMinor === 0 && !ctx.belowMinorUnit) return { action: 'none', text: 'No money to recover: these units fall within the customer\'s allowance or minimum charge. Fix the cause so it does not happen on a paid tier.' };

  const over = ctx.amountMinor !== null && ctx.amountMinor < 0;
  if (over) {
    const r = ctx.rules;
    if ((cause === 'retry_new_identifier' || cause === 'resent_after_window' || cause === 'billed_non_billable') && r?.cancelWindowHours && ctx.receivedAt !== undefined) {
      const deadline = Math.min(ctx.receivedAt + r.cancelWindowHours * 3_600_000, ctx.periodEnd + r.lateArrivalGraceSeconds * 1000);
      if (ctx.now < deadline) {
        return { action: 'cancel', deadline: iso(deadline), ...(ctx.identifier ? { identifier: ctx.identifier } : {}), text: `Cancel the ${cause === 'billed_non_billable' ? '' : 'duplicate '}event${ctx.identifier ? ` (identifier ${ctx.identifier})` : ''} before ${day(deadline)}: ${P} then leaves it off the invoice.` };
      }
    }
    // Orb: an event can be deprecated (ignored for billing) until its period is invoiced, with no window after receipt.
    if (r?.provider === 'orb' && (cause === 'retry_new_identifier' || cause === 'billed_non_billable') && ctx.identifier && !ctx.invoiceClosed) {
      const deadline = ctx.periodEnd + r.lateArrivalGraceSeconds * 1000;
      if (ctx.now < deadline) {
        return { action: 'cancel', deadline: iso(deadline), identifier: ctx.identifier, text: `Deprecate the ${cause === 'billed_non_billable' ? '' : 'duplicate '}event (idempotency key ${ctx.identifier}) in Orb before ${day(deadline)}, when Orb issues this period's invoice: Orb then ignores it for billing.` };
      }
    }
    const open = ctx.now < ctx.periodEnd && !ctx.invoiceClosed;
    return { action: 'credit', text: `Credit ${amount.replace(/^[−-]/, '')} to ${ctx.customer} (a credit note or a balance adjustment)${open ? `, or correct the usage before the period ends on ${day(ctx.periodEnd)}` : ''}.${ctx.invoiceClosed ? closedNote(r?.provider, 'over') : ''}` };
  }

  const resendable = UNDER.has(cause) || cause.startsWith('dropped:');
  // Orb refuses an event older than its grace period for reporting usage at normal ingestion, but takes it in a
  // backfill until the period's invoice is issued. So for Orb the age limit changes how an event is sent, not whether
  // it still can be: without this, every event past the grace period was "too late, bill by hand", and the backfill
  // file stayed empty exactly when the meter states the account's grace period (maxEventAgeDays), as advised.
  const orb = ctx.rules?.provider === 'orb';
  const tooOld = (cause === 'dropped:rejected:too_old' && !orb) || cause === 'dropped:rejected:stripe:timestamp_too_far_in_past' || cause === 'dropped:late' || cause === 'dropped:outside_period';
  if (resendable && !tooOld && ctx.rules && !ctx.invoiceClosed) {
    const closes = ctx.periodEnd + ctx.rules.lateArrivalGraceSeconds * 1000;
    // The Orb profile models no age limit (3650 days) unless the meter states the account's: then the documented default.
    const orbGraceDays = ctx.rules.maxEventAgeDays >= 3650 ? ORB_DEFAULT_GRACE_HOURS / 24 : ctx.rules.maxEventAgeDays;
    const pastOrbGrace = orb && (cause === 'dropped:rejected:too_old' || (ctx.eventTime !== undefined && ctx.now >= ctx.eventTime + orbGraceDays * 86_400_000));
    const deadline = ctx.eventTime !== undefined && !orb ? Math.min(ctx.eventTime + ctx.rules.maxEventAgeDays * 86_400_000, closes) : closes;
    if (ctx.now < deadline && pastOrbGrace && cause !== 'wrong_quantity') {
      return { action: 'resend', deadline: iso(deadline), ...(ctx.identifier ? { identifier: ctx.identifier } : {}), text: `Send it in an Orb backfill, closed by ${day(deadline)}: it is older than Orb's grace period for reporting usage, so Orb refuses it the normal way, and a backfill closed before Orb issues this period's invoice is billed on it (${amount}).` };
    }
    if (ctx.now < deadline) {
      const how = cause === 'shared_identifier' ? 'Send the dropped events again, each under a new, unique identifier'
        : cause === 'wrong_quantity' ? `Send a correction for the missing ${ctx.unitsText ?? 'units'}`
        : cause === 'provider_shortfall' ? 'Find the events that never arrived and send them'
        : cause === 'unmapped_customer' ? 'Map the customer (or set them up for billing), then send their usage'
        : cause.startsWith('dropped:') ? 'Fix what the provider refused, then send it again'
        : cause === 'not_yet_sent' ? `If it has still not arrived, send it${ctx.identifier ? ` with its original identifier (${ctx.identifier})` : ''}`
        : `Send it now${ctx.identifier ? ` with its original identifier (${ctx.identifier})` : ''}`;
      return { action: 'resend', deadline: iso(deadline), ...(ctx.identifier ? { identifier: ctx.identifier } : {}), text: `${how} by ${day(deadline)}: ${P} then bills it on this period's invoice (${amount}).` };
    }
  }
  if (cause === 'credit_overapplied') return { action: 'invoice_item', text: `Check ${ctx.customer}'s credit grants with the provider; if the balance was right, bill the ${amount} of usage beyond it as ${byHand(ctx.rules?.provider)}, and fix the grant so the next invoice is right.` };
  if (cause === 'credit_not_applied') return { action: 'credit', text: `Check which prices ${ctx.customer}'s credit covers; if it should have applied, credit the customer the ${amount.replace(/^[−-]/, '')} their prepaid balance should have covered.` };
  if (cause === 'wrong_discount') return { action: 'invoice_item', text: `Discounted more than agreed: bill the ${amount} difference as ${byHand(ctx.rules?.provider)} on the next invoice for ${ctx.customer}, and fix the coupon so the next invoice is right.` };
  if (cause === 'usage_price' || cause === 'base_fee' || cause === 'minimum') return { action: 'invoice_item', text: `Bill the missing ${amount} as ${byHand(ctx.rules?.provider)} on the next invoice for ${ctx.customer}, and correct the price so the next invoice is right.` };
  if (cause === 'unbilled_overage') return { action: 'invoice_item', text: `Bill ${amount} as ${byHand(ctx.rules?.provider)}, and add the usage price to the subscription of ${ctx.customer}.` };
  if (cause === 'unmapped_customer') return { action: 'fix_setup', text: `Map ${ctx.customer} to a billing customer (or set them up for billing). Their usage for this period can then only be billed by hand: ${amount}.` };
  if (ctx.invoiceClosed) return { action: 'invoice_item', text: `Too late to send it the normal way: ${P} has already finalized the invoice for this period, so usage sent now is not billed on it. Bill ${amount} by hand, as ${byHand(ctx.rules?.provider)} on the next invoice for ${ctx.customer}.${closedNote(ctx.rules?.provider, 'under')}` };
  return { action: 'invoice_item', text: `Too late to send it the normal way${ctx.rules ? ': the period\'s invoice has closed or the event is past the age limit' : ''}. Bill ${amount} by hand, as ${byHand(ctx.rules?.provider)} on the next invoice for ${ctx.customer}.` };
}

export const CATEGORY_LABELS: Record<string, string> = {
  missing_usage: 'Missing usage',
  delayed_usage: 'Late usage',
  duplicate_usage: 'Counted twice',
  quantity_mismatch: 'Wrong quantity',
  customer_attribution: 'Wrong customer',
  identifier_mismatch: 'Identifier mismatch',
  unmapped_customer: 'No billing customer',
  not_in_ledger: 'Billed, not in your records',
  non_billable_usage: 'Billed, marked not billable',
  unexplained_difference: 'Unexplained difference',
  invoice_quantity: 'Invoice quantity',
  pricing: 'Wrong price',
  unbilled_overage: 'Unbilled overage',
  missing_invoice: 'Missing invoice',
  duplicate_invoice: 'Invoiced twice',
  unexpected_charge: 'Unexpected charge',
};
export const categoryLabel = (c: string) => CATEGORY_LABELS[c] ?? c;
