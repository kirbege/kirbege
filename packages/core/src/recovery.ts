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
  /**
   * The meter adds events up and the provider subtracts a negative value (meter.ts allowNegative, with a sum): an
   * event counted in error can be offset by one of the same size and sign reversed, until the period is invoiced.
   * Unset: no such correction is named.
   */
  negativeCorrection?: boolean;
}

export interface RecoveryContext {
  now: number;
  periodEnd: number;
  rules?: RecoveryRules;
  /** The usage event's time, for event-level findings. */
  eventTime?: number;
  /** The period's usage is already on a finalized invoice: usage sent or corrected now is not billed on it. */
  invoiceClosed?: boolean;
  /** The finding is about what an invoice charges that is not final yet: nobody has been charged yet. "a draft" or "pending". */
  draftInvoice?: 'a draft' | 'pending';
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

/** What to check before sending a negative value: it corrects a sum, and Stripe never bills a period below zero. */
const negativeCaveat = (p?: string) => ` This works on a meter that adds events up, not on one that keeps the last or the largest value${p === 'stripe' ? '; Stripe bills a period whose total is below zero as zero' : ''}.`;
const negativeNote = (ctx: RecoveryContext) => (ctx.rules?.negativeCorrection ? ` (on a meter that adds events up, an event with the quantity negated takes it off the total${ctx.rules.provider === 'stripe' ? '; Stripe bills a total below zero as zero' : ''})` : '');

const UNDER = new Set(['never_sent', 'not_yet_sent', 'shared_identifier', 'resend_grew', 'provider_shortfall', 'wrong_quantity', 'wrong_customer', 'unmapped_customer']);

/**
 * The identifier for an event sent again when the provider has used its own for another: one counted for the wrong
 * customer, or one of several customers' events under one identifier. It drops another event under that one as a
 * duplicate, whoever it billed. Always the same for the same event, so sending the correction twice still bills once.
 * `customer`: for an identifier several customers' events share, so that each of them gets one of its own.
 */
export const correctedIdentifier = (id: string, customer?: string) => `${id}:corrected${customer === undefined ? '' : `:${customer}`}`;

export function recoveryFor(cause: string, ctx: RecoveryContext): Recovery {
  const P = providerName(ctx.rules?.provider);
  const amount = ctx.amount ?? 'the amount';
  if (cause === 'identifier_mismatch') return { action: 'none', text: 'Nothing to recover: it was billed. Fix how retries build identifiers, so the next lost response does not bill twice.' };
  if (cause === 'wrong_value') {
    // Its identifier is used up at the provider: sent again as it is, the event is dropped as a repeat, or counted on top.
    if (ctx.amountMinor === null) return { action: 'investigate', text: `Find out what ${P} charged for this event before correcting anything. Do not send it again under its own identifier${ctx.identifier ? ` (${ctx.identifier})` : ''}: ${P} drops it as a duplicate, or counts it a second time.` };
    if (ctx.amountMinor === 0) return { action: 'none', text: 'No money to recover: both values cost the same here. Fix where the value is set when usage is sent, so it does not happen where they do not.' };
    const owed = ctx.amountMinor > 0;
    const done = owed ? `Bill ${amount} by hand, as ${byHand(ctx.rules?.provider)} on the next invoice for ${ctx.customer}` : `Credit ${amount.replace(/^[−-]/, '')} to ${ctx.customer} (a credit note or a balance adjustment)`;
    return { action: owed ? 'invoice_item' : 'credit', text: `${done}: the difference between what the event was billed at and what it should have been. Do not send it again under its own identifier${ctx.identifier ? ` (${ctx.identifier})` : ''}: ${P} drops it as a duplicate, or counts it a second time.${ctx.invoiceClosed ? closedNote(ctx.rules?.provider, owed ? 'under' : 'over') : ''}` };
  }
  if (cause === 'usage_after_billing_ended') return { action: 'investigate', text: `Look at ${ctx.customer}'s subscription first. If it renews inside the period, its next invoice bills this usage: do nothing, or it is charged twice. If it ended, check whether they should still have access, and bill this by hand only if their terms make usage after the end billable.` };
  if (cause === 'missing_invoice') return { action: 'fix_setup', text: `Check the subscription of ${ctx.customer} in ${P}: if the invoice should exist, issue it.` };
  if (cause === 'duplicate_invoice') return { action: 'credit', text: `Void or credit the duplicate invoice for ${ctx.customer}${ctx.amount ? ` (${ctx.amount.replace(/^[−-]/, '')})` : ''}, and find what issued it twice.` };
  if (cause === 'commitment_shortfall') return { action: 'invoice_item', text: `Check the commitment's true-up for ${ctx.customer}: the difference is ${(ctx.amount ?? 'the amount').replace(/^[−-]/, '')}. If too little was billed, bill the rest by hand; if too much, credit it.` };
  if (cause === 'credit_note') return { action: 'investigate', text: `Find out why ${ctx.customer} was credited ${(ctx.amount ?? 'this amount').replace(/^[−-]/, '')} after the invoice. If it corrects an over-billing in this report, mark that finding resolved; if not, find out who issued it and why.` };
  if (cause === 'credit_held_back') return { action: 'investigate', text: `Check what ${ctx.customer}'s credit was granted for. If it was meant for this usage, correct the grant (its currency, effective date or prices) and credit the customer ${ctx.amount ? `up to ${amount.replace(/^[−-]/, '')}` : 'for the usage it should have covered'}; if it was meant for a later period, nothing is owed.` };
  if (cause === 'one_off_charge') return { action: 'investigate', text: `Check that ${ctx.customer} agreed to this charge (${(ctx.amount ?? 'the amount').replace(/^[−-]/, '')}). If not, credit it and find what added it; if it was agreed, nothing to do.` };
  if (cause === 'currency') return { action: 'fix_setup', text: 'Align the plan\'s currency with the customer\'s price, then reconcile again.' };
  if (cause === 'other_customer_id') return { action: 'fix_setup', text: `Map ${ctx.customer} to their ID at ${P} (\`kirbege customers\` writes a customer map), then reconcile again. If the ID in the send log is another customer's, this usage was billed to them.` };
  if (cause === 'unpriced_value') return { action: 'fix_setup', text: `Give this value a plan in dimension.plans and reconcile again: ${ctx.customer}'s usage of it is then priced and compared with what was billed. Check that the billing provider has a price for it too.` };
  if (cause === 'billed_next_period' || cause === 'period_tail') return { action: 'investigate', text: `Do not bill it by hand yet: ${cause === 'billed_next_period' ? `${P} bills it on the next period's invoice` : `if it was sent after the period ended, ${P} bills it on the next period's invoice`}, and a charge added now would bill it twice. Check the next period's report for the same ${ctx.unitsText ?? 'units'}. Bill ${amount} by hand only if ${ctx.customer} has no next invoice (a cancellation) or its terms differ.` };
  if (cause === 'billed_from_previous_period' || cause === 'period_head') return { action: 'none', text: `Nothing to credit: this is usage from the end of the period before, billed a period late. Check only if ${ctx.customer}'s terms changed between the two periods.` };
  if (cause === 'total_reset') return { action: 'investigate', text: `Check ${P} for what it billed ${ctx.customer} in this period. If it billed the lower total, bill the difference by hand (${(ctx.amount ?? 'the amount').replace(/^[−-]/, '')}), and make the application start its count where the provider starts the period.` };
  if (cause === 'count_disagrees') return { action: 'investigate', text: `Nothing to bill or credit for this: find out why ${P}'s count for ${ctx.customer} is not what their invoice bills. Read it again for the period, and check for events counted or cancelled after the invoice was finalized.` };
  if (cause === 'systematic_difference') return { action: 'fix_setup', text: 'Check that both sides count the same thing before reading any amount: the unit, a multiplier at the provider, the column your records are read from, and filters on one side. Then reconcile again.' };
  if (cause === 'other_period_invoice') return { action: 'investigate', text: `Compare the same period on both sides before acting: run ${ctx.customer} on the period their invoice covers (\`--customer-periods invoices\`). Nothing here shows a wrong bill.` };
  if (cause === 'provider_excess' || cause === 'non_billable_counted' || cause === 'not_in_ledger') {
    // The provider's count is its own; what is unproven is that the records are complete. So the first step is to find
    // the usage, never to credit it.
    const closes = ctx.periodEnd + (ctx.rules?.lateArrivalGraceSeconds ?? 0) * 1000;
    const open = ctx.now < closes && !ctx.invoiceClosed;
    const size = ctx.amount ? ` by ${ctx.amount.replace(/^[−-]/, '')}` : '';
    const fix = open
      ? `correct the usage before the invoice closes on ${day(closes)}${negativeNote(ctx)}, or credit it after.`
      : `credit it (a credit note or a balance adjustment).${ctx.invoiceClosed ? closedNote(ctx.rules?.provider, 'over') : ''}`;
    if (cause === 'non_billable_counted') {
      return { action: 'investigate', text: `The excess is the same quantity your records mark as not billable, so that usage looks to have been sent to ${P} and billed. Check what your sender leaves out before crediting anyone: the identifiers you send, or a recorded run, show the events. If it was sent, ${ctx.customer} is over-charged${size}: ${fix} Then make the sender apply the same rule as your records. If it was not sent, the excess is other usage your records lack: compare the two by day to find it.` };
    }
    return { action: 'investigate', text: `Find the usage ${P} counted that your records lack before crediting anyone: compare the two by day, and by event where you have the identifiers. If your records are complete, ${ctx.customer} is over-charged${size}: ${fix} If your records miss usage, fix the export: nothing is owed.` };
  }
  if (cause === 'sent_ahead_of_usage') {
    // Read from the times of the sends, with nothing that matches event by event: a repeat is the likeliest reading and
    // not the only one. So the first step is to look at the sender, never to credit.
    const closes = ctx.periodEnd + (ctx.rules?.lateArrivalGraceSeconds ?? 0) * 1000;
    const open = ctx.now < closes && !ctx.invoiceClosed;
    const size = ctx.amount ? ` by ${ctx.amount.replace(/^[−-]/, '')}` : '';
    const fix = open
      ? `correct the usage before the invoice closes on ${day(closes)}${negativeNote(ctx)}, or credit it after.`
      : `credit it (a credit note or a balance adjustment).${ctx.invoiceClosed ? closedNote(ctx.rules?.provider, 'over') : ''}`;
    return { action: 'investigate', text: `Look at the sender before crediting anyone: the run just before the send this finding names, and how the sends are dated. If a send was repeated, ${ctx.customer} is over-charged${size}: ${fix} If the sender dates usage before it happens, or your records miss usage, nothing is owed.` };
  }
  if (cause === 'unexplained' || cause === 'ledger_duplicate' || cause === 'provider_unread' || cause === 'rounding') return { action: 'investigate', text: 'Investigate before acting: find out whether your records or the provider are right, then credit or bill the difference.' };
  if (ctx.amountMinor === 0 && !ctx.belowMinorUnit) return { action: 'none', text: 'No money to recover: these units fall within the customer\'s allowance or minimum charge. Fix the cause so it does not happen on a paid tier.' };

  if (ctx.draftInvoice) return { action: 'fix_setup', text: `Nothing to bill or credit yet: ${ctx.customer}'s invoice is still ${ctx.draftInvoice}. Correct the price in ${P} before it is final, and check the invoice again then. Only if it is issued as it is now is ${amount.replace(/^[−-]/, '')} owed.` };

  const over = ctx.amountMinor !== null && ctx.amountMinor < 0;
  if (over) {
    const r = ctx.rules;
    if ((cause === 'retry_new_identifier' || cause === 'resent_after_window' || cause === 'billed_non_billable') && r?.cancelWindowHours && ctx.receivedAt !== undefined && !ctx.invoiceClosed) {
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
    // Past the cancellation window and before the invoice: where the meter adds events up and the provider subtracts a
    // negative value, an event of the same size with the sign reversed takes the usage off the period's total.
    const closes = ctx.periodEnd + (r?.lateArrivalGraceSeconds ?? 0) * 1000;
    const open = ctx.now < closes && !ctx.invoiceClosed;
    const usageCause = cause === 'retry_new_identifier' || cause === 'resent_after_window' || cause === 'billed_non_billable' || cause === 'wrong_quantity' || cause === 'wrong_customer';
    if (open && usageCause && r?.negativeCorrection) {
      return { action: 'credit', text: `Before the invoice closes on ${day(closes)}, take the usage off the period's total: send ${P} an event for ${ctx.customer} with the same quantity and the sign reversed (${ctx.unitsText ? `−${ctx.unitsText}` : 'a negative value'}), under a new identifier, dated in this period.${negativeCaveat(r.provider)} After the invoice, credit ${amount.replace(/^[−-]/, '')} to ${ctx.customer} (a credit note or a balance adjustment).` };
    }
    return { action: 'credit', text: `Credit ${amount.replace(/^[−-]/, '')} to ${ctx.customer} (a credit note or a balance adjustment)${open ? `, or correct the usage before the invoice closes on ${day(closes)}` : ''}.${ctx.invoiceClosed ? closedNote(r?.provider, 'over') : ''}` };
  }

  // What the event is sent under: an event counted for another customer has used its own (correctedIdentifier).
  // One that several events share is not named at all: each of them needs its own.
  const sendAs = cause === 'shared_identifier' ? undefined : ctx.identifier && cause === 'wrong_customer' ? correctedIdentifier(ctx.identifier) : ctx.identifier;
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
      return { action: 'resend', deadline: iso(deadline), ...(sendAs ? { identifier: sendAs } : {}), text: `Send it${cause === 'wrong_customer' && sendAs ? ` under a new identifier (${sendAs}: Orb already counted ${ctx.identifier} for another customer)` : cause === 'shared_identifier' ? ' under a new, unique identifier (Orb already counted another event under this one)' : ''} in an Orb backfill, closed by ${day(deadline)}: it is older than Orb's grace period for reporting usage, so Orb refuses it the normal way, and a backfill closed before Orb issues this period's invoice is billed on it (${amount}).` };
    }
    if (ctx.now < deadline) {
      const how = cause === 'shared_identifier' ? 'Send the dropped events again, each under a new, unique identifier'
        : cause === 'wrong_quantity' ? `Send a correction for the missing ${ctx.unitsText ?? 'units'}`
        : cause === 'provider_shortfall' ? 'Find the events that never arrived and send them'
        : cause === 'unmapped_customer' ? 'Map the customer (or set them up for billing), then send their usage'
        : cause === 'wrong_customer' ? `Send it for ${ctx.customer} under a new identifier${ctx.identifier ? `, for example ${sendAs}` : ''} (${P} already counted ${ctx.identifier ?? 'the first one'} for another customer, and may drop a second event with it as a duplicate)`
        : /^dropped:rejected:(http:(5\d\d|408|409)|send:failed)$/.test(cause) ? `Send it again${ctx.identifier ? ` with its original identifier (${ctx.identifier})` : ''}`
        : cause.startsWith('dropped:') ? 'Fix what the provider refused, then send it again'
        : cause === 'not_yet_sent' ? `If it has still not arrived, send it${ctx.identifier ? ` with its original identifier (${ctx.identifier})` : ''}`
        : `Send it now${ctx.identifier ? ` with its original identifier (${ctx.identifier})` : ''}`;
      return { action: 'resend', deadline: iso(deadline), ...(sendAs ? { identifier: sendAs } : {}), text: `${how} by ${day(deadline)}: ${P} then bills it on this period's invoice (${amount}).` };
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
  unpriced_usage: 'No price',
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
