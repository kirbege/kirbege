/**
 * Root causes. One bug usually produces many findings: an ID generator that repeats itself drops a dozen events,
 * an outage leaves a block of hours unsent. Findings with the same cause form a group with one title, one total and
 * one piece of advice, so a team fixes the cause once instead of reading every finding.
 */

import { STRIPE_METER_ERROR_CODES } from './meter-errors.js';

export interface CauseInfo {
  /** "events were never sent to the provider" — completes "N …". */
  label: string;
  /** The same for one: "event was never sent to the provider". */
  one?: string;
  /** What usually produces it and what to do. */
  advice: string;
}

/** Causes for events the provider received but would not count (findings with cause `dropped:<key>`). */
export const DROPPED_CAUSES: Record<string, CauseInfo> = {
  duplicate: {
    label: 'events were dropped as duplicates of an identifier already used',
    one: 'event was dropped as a duplicate of an identifier already used',
    advice: 'The provider keeps one event per identifier, across all customers. Make identifiers unique per usage event and stable across retries: derive them from the request (customer and request ID), not from a counter or a timestamp.',
  },
  'rejected:too_old': {
    label: 'events arrived too old for the provider to accept',
    one: 'event arrived too old for the provider to accept',
    advice: 'They were sent after the provider\'s age limit (Stripe 35 days, Metronome 34). Send usage as it happens, and alert when a backlog builds up; once rejected, it can only be billed by hand.',
  },
  'rejected:too_far_in_future': {
    label: 'events were rejected as dated in the future',
    one: 'event was rejected as dated in the future',
    advice: 'Check clocks and time zones where the events are built: timestamps must be UTC and not ahead of the provider\'s clock.',
  },
  superseded: {
    label: 'events were replaced by a later event in the same hour or day',
    one: 'event was replaced by a later event in the same hour or day',
    advice: 'The meter is set to keep one event per customer in each hour or day (Stripe: event_time_window), and counts the last one to arrive. Send one total per window, or remove the window from the meter if every event is usage of its own.',
  },
  late: {
    label: 'events arrived after the period\'s invoice was cut off',
    one: 'event arrived after the period\'s invoice was cut off',
    advice: 'Usage for a period must reach the provider before its invoice is finalized. Flush queues at the end of each period, or bill late usage in the next one deliberately.',
  },
  outside_period: {
    label: 'events were counted in another period',
    one: 'event was counted in another period',
    advice: 'Their timestamps fall outside this billing period. Check the time zone and the timestamp the usage is dated with (when it happened, not when it was sent).',
  },
};

export const CAUSES: Record<string, CauseInfo> = {
  not_yet_sent: {
    label: 'events are not in the send log yet',
    one: 'event is not in the send log yet',
    advice: 'They happened after the send log\'s last event, more recently than your slowest delivery: they may still be on their way. Run again shortly before the invoice closes; if they are still missing then, they were never sent.',
  },
  never_sent: {
    label: 'events were never sent to the provider',
    one: 'event was never sent to the provider',
    advice: 'Your records have them; no request carried them. Look for an outage, a crashed worker or a queue that stopped in that window, then send them (with their original identifiers) before the invoice closes.',
  },
  shared_identifier: {
    label: 'identifiers were each used by several events, so the extra events were dropped',
    one: 'identifier was used by several events, so the extra events were dropped',
    advice: 'Your ID generator repeated itself (a counter that was reset, not saved, or shared by two workers). Derive identifiers from the event itself, such as the customer and the request ID.',
  },
  retry_new_identifier: {
    label: 'events were counted twice: a retry went out under a new identifier',
    one: 'event was counted twice: a retry went out under a new identifier',
    advice: 'Retries must reuse the original identifier. Generate it once, when the usage happens, and store it with the request; never per attempt.',
  },
  resent_after_window: {
    label: 'events were counted again after the deduplication window',
    one: 'event was counted again after the deduplication window',
    advice: 'The provider only remembers identifiers for a while (Stripe about 24 hours). Replays and backfills must skip events already delivered: keep a record of what was sent. Read from a provider it is potential, even when the provider\'s own count is above your records by these units: over-billing read from a provider is never confirmed.',
  },
  sent_ahead_of_usage: {
    label: 'customers had more usage sent than your records hold up to the time it was sent: usage sent twice',
    one: 'customer had more usage sent than your records hold up to the time it was sent: usage sent twice',
    advice: 'With no identifier on the events, a send repeated after a lost answer or a failed save is counted twice. The finding names the send from which more had been sent than recorded: look at the run just before it. Send an identifier made from the usage itself, the same on every retry, and save what was sent before sending it. Read from a send log alone it is to investigate; from a test recording, potential: never confirmed.',
  },
  wrong_quantity: {
    label: 'events were sent with a different quantity from your records',
    one: 'event was sent with a different quantity from your records',
    advice: 'Compare how the quantity is computed where usage is recorded and where it is reported: rounding, units (seconds vs minutes, tokens vs thousands) and partial updates.',
  },
  wrong_value: {
    label: 'events were billed at another price: sent with another model, tier or time than your records hold',
    one: 'event was billed at another price: sent with another model, tier or time than your records hold',
    advice: 'The field that sets the price (a model, a tier), or the time, differs between your records and the request. Check where it is set when usage is sent: a default, an alias, a version name, or a clock. The amount is the difference between the two prices. Do not send the event again under its own identifier: it was already billed once.',
  },
  wrong_customer: {
    label: 'findings come from usage billed to the wrong customer',
    one: 'finding comes from usage billed to the wrong customer',
    advice: 'The customer field of the request does not match your records. Check how customers are looked up when usage is reported, especially for accounts that were merged or moved.',
  },
  identifier_mismatch: {
    label: 'events were billed under a different identifier from your records',
    one: 'event was billed under a different identifier from your records',
    advice: 'No money is lost here, but a retry that creates a new identifier will bill twice the next time a response is lost. Make the identifier in your records the one you send.',
  },
  not_in_ledger: {
    label: 'events were billed that your records do not have',
    one: 'event was billed that your records do not have',
    advice: 'Either your export misses some usage, or something else reports usage for these customers. Find the source of these identifiers before crediting anyone. Potential where the provider\'s own count is above your records by these units; to investigate where only the send log says so.',
  },
  billed_non_billable: {
    label: 'events were billed that your records mark as not billable',
    one: 'event was billed that your records mark as not billable',
    advice: 'Your records hold this usage with billable = false (a failed job, internal or test traffic), yet it was sent and billed. Make the pipeline apply the same rule as your records before it sends usage, and credit what was billed.',
  },
  one_off_charge: {
    label: 'one-off charges no plan describes are on invoices',
    one: 'one-off charge no plan describes is on an invoice',
    advice: 'A charge was added to the invoice outside the subscription (a Stripe invoice item, a manual line). It may have been agreed, such as a setup fee or services; if not, credit it and find what added it. Shown to investigate, never counted as exposure.',
  },
  unmapped_customer: {
    label: 'customers have usage but no billing customer',
    one: 'customer has usage but no billing customer',
    advice: 'Add them to the customer map, or set them up for billing. Until then their usage is not billed.',
  },
  other_customer_id: {
    label: 'customers were sent for under an ID your records do not have',
    one: 'customer was sent for under an ID your records do not have',
    advice: 'Your records and the provider probably name the same customers in two ways. Give Kirbege a customer map (`kirbege customers` writes one) and reconcile again: until then their usage is compared with nothing, and no loss or over-billing is claimed. If the two IDs are two customers, this usage was billed to the wrong one.',
  },
  unpriced_value: {
    label: 'customers have usage under a value with no plan',
    one: 'customer has usage under a value with no plan',
    advice: 'A value of the pricing dimension (a model, a tier) is in the usage and has no plan in `dimension.plans`, usually because it was added since the config was written. Add its plan and reconcile again. Check whether the billing provider has a price for it: usage a provider has no price for may be counted and never billed. Shown to investigate, never counted as exposure.',
  },
  ledger_duplicate: {
    label: 'customers have rows repeated exactly in your usage export',
    one: 'customer has rows repeated exactly in your usage export',
    advice: 'Rows with the same ID, customer, quantity and time are counted once. A repeated row is usually the export (a join that fans out, a batch exported twice); if they are distinct usage, give each its own ID.',
  },
  provider_unread: {
    label: 'customers whose usage the provider could not report',
    one: 'customer whose usage the provider could not report',
    advice: 'The provider had no data for them (no such customer, no subscription, or billing periods that do not line up with this run). Check the customer map and the period before treating any of it as lost.',
  },
  other_period_invoice: {
    label: 'customers are invoiced for another period than this run reads',
    one: 'customer is invoiced for another period than this run reads',
    advice: 'The invoice bills usage from outside the period (a subscription that renews on the 15th, a run for the calendar month), bills only part of it (a customer who started on the 10th) or does not say how much, so its quantity cannot be compared with this period\'s usage. Run each customer on their own billing period (`--customer-periods invoices`), or give the period their invoice covers.',
  },
  rounding: {
    label: 'invoices differ from the plan by rounding only',
    one: 'invoice differs from the plan by rounding only',
    advice: 'A difference of a minor unit per price line is how the provider rounds (per line, per tier or on the total). Set the plan\'s rounding to the provider\'s if it recurs.',
  },
  duplicate_invoice: {
    label: 'customers were invoiced twice for the same usage',
    one: 'customer was invoiced twice for the same usage',
    advice: 'Two finalized invoices bill the same period and usage. Void or credit the duplicate, and check what issued it (a retried job, a second subscription).',
  },
  provider_shortfall: {
    label: 'customers were billed for less usage than your records show',
    one: 'customer was billed for less usage than your records show',
    advice: 'The provider counted less than your records. Without an ID per event, Kirbege cannot say which events: export the identifier you send, or record a test run, to find out.',
  },
  provider_excess: {
    label: 'customers were billed for more usage than your records show',
    one: 'customer was billed for more usage than your records show',
    advice: 'The provider counted more than your records. It is an over-charge only if your records hold all of the customer\'s billable usage, which the inputs cannot show: an export that is filtered, cut at the period\'s edges or missing a second sender reads the same way. Compare the two by day, and export the identifier you send (or record a run) to see which events. Do not credit anyone before that.',
  },
  non_billable_counted: {
    label: 'customers look to have been billed for usage your records mark as not billable',
    one: 'customer looks to have been billed for usage your records mark as not billable',
    advice: 'The provider counted more than your billable records, by the same quantity your records mark as not billable (a failed job, internal or test traffic). That usage looks to have been sent and billed. It is potential and not confirmed, because two totals of the same size do not show that the same events were counted. Check what your sender leaves out, and export the identifier you send (or record a run) to see the events. If it was sent, credit it, and make the sender apply the same rule as your records.',
  },
  count_disagrees: {
    label: 'customers have a count at the provider that neither their records nor their invoice bear out',
    one: 'customer has a count at the provider that neither their records nor their invoice bear out',
    advice: 'What a customer owes is the difference between your records and their invoice, and that is all this report claims for them. The count is worth a look all the same. It may have been read for another time, meter or filter; it may have changed after the invoice was finalized (an event counted late, or cancelled since); or the invoice may have been corrected by hand. Read the count for the period again, and do not send or cancel events because of it alone: the bill does not rest on it.',
  },
  systematic_difference: {
    label: 'customers were all counted at one common ratio of your records',
    one: 'customer was counted at a ratio of your records that others share',
    advice: 'Usage lost or added event by event moves each customer by a different amount. One ratio for most customers means the two sides count different things: check the unit on both (tokens against thousands, seconds against minutes), any multiplier or transformation on the provider\'s price or meter, the column your records are read from, and filters applied on one side only. If both sides do count the same thing, every one of these customers is billed at that ratio: a send log (`--recording`) shows which. Shown to investigate, never counted as exposure.',
  },
  resend_grew: {
    label: 'customers had sends refused as duplicates that carried more units than the first',
    one: 'customer had sends refused as duplicates that carried more units than the first',
    advice: 'The provider keeps the first event under an identifier and refuses the rest, whatever they carry. An application that sends a difference again after it has grown, under the same identifier, loses the growth when it takes "already exists" as delivered. Record what is being sent before sending it; on a retry send that same amount, and send the rest under a new identifier.',
  },
  total_reset: {
    label: 'customers\' running totals fell before the period ended',
    one: 'customer\'s running total fell before the period ended',
    advice: 'The meter keeps the last value sent in a billing period. Your application started its count again before the provider\'s period ended, so the lower total replaced the higher one and the usage counted before it is on no bill. Start the count where the provider starts the period (the subscription\'s current period start), not at a date the application works out itself; months the renewal day does not exist in (the 29th to the 31st) are where the two usually part.',
  },
  unexplained: {
    label: 'customers\' totals differ and no event explains it',
    one: 'customer\'s total differs and no event explains it',
    advice: 'Each finding says where the two totals part, when both sides are dated. More sent than recorded is most often one send repeated; less is most often usage never sent, at the end of the period or after a failed run. Check also that your export and the provider cover the same period, customers and meter, and that IDs match.',
  },
  late_units_not_invoiced: {
    label: 'customers had usage reach the provider after the period\'s invoice was finalized',
    one: 'customer had usage reach the provider after the period\'s invoice was finalized',
    advice: 'The provider counts usage that arrives after the invoice is finalized, and bills it on no invoice. Report the end of each period before its invoice closes, or lengthen the grace period between the two (Stripe: up to 72 hours, in Billing settings).',
  },
  period_tail: {
    label: 'customers have usage dated after the last send of the period',
    one: 'customer has usage dated after the last send of the period',
    advice: 'The reporting job ran for the last time before the period ended, and what was used after that run is not on this period\'s bill. If the next period\'s report shows the same units billed there, they were billed a period late; if not, they were never sent. Report the end of a period before its invoice closes, dated when the usage happened.',
  },
  period_head: {
    label: 'customers were billed in this period for usage dated in the period before',
    one: 'customer was billed in this period for usage dated in the period before',
    advice: 'The first send of this period carried usage from the end of the one before. It is the other side of "usage dated after the last send of the period" in that period\'s report: the same units, billed a period late. Nothing to credit unless the customer\'s terms changed between the two periods.',
  },
  billed_next_period: {
    label: 'events were sent dated in the next period, and are billed there',
    one: 'event was sent dated in the next period, and is billed there',
    advice: 'The usage happened in this period and its event carries a time in the next (an hour stamped with its end, or the time of sending): the provider bills it one period late. Do not bill it by hand, or it is billed twice. Date each event when the usage happened; a period\'s end is exclusive.',
  },
  billed_from_previous_period: {
    label: 'events billed in this period are dated in the period before in your records',
    one: 'event billed in this period is dated in the period before in your records',
    advice: 'The other side of "sent dated in the next period" in the report for the period before: the same events, billed a period late. Nothing to credit unless the customer\'s terms changed between the two periods.',
  },
  missing_invoice: {
    label: 'customers have billable usage but no invoice for the period',
    one: 'customer has billable usage but no invoice for the period',
    advice: 'The invoice may not be issued yet. If it should be, check the customer\'s subscription: usage from a customer with no active subscription (a lapsed or cancelled plan) is never billed unless someone notices.',
  },
  currency: {
    label: 'invoices are in a different currency from the plan',
    one: 'invoice is in a different currency from the plan',
    advice: 'The plan and the customer\'s price use different currencies; they are not compared.',
  },
  late_not_invoiced: {
    label: 'events reached the provider after the invoice was finalized: counted, but not billed',
    one: 'event reached the provider after the invoice was finalized: counted, but not billed',
    advice: 'The provider counts late usage but bills it on no invoice, this one or the next: bill it by hand. Then find what delays sending (a queue, a batch job, retries) and flush usage before the period closes, or ask the provider for a longer grace period.',
  },
  meter_not_billed: {
    label: 'customers had usage counted on a meter no invoice line bills',
    one: 'customer had usage counted on a meter no invoice line bills',
    advice: 'The customer\'s price moved to another meter (or was removed), and usage kept arriving on the old meter: it is counted, and billed on no line. Send the customer\'s usage to the meter their price uses now, and bill what was missed by hand if their terms make it billable.',
  },
  usage_after_billing_ended: {
    label: 'customers had usage counted after their last usage line ended',
    one: 'customer had usage counted after their last usage line ended',
    advice: 'Two things look alike here. A subscription that ended inside the period (a cancellation): the provider kept counting usage sent for the customer after it, which is on no invoice and may be owed by no one. Or one that renews inside the period: its next invoice bills this usage, and billing it by hand would charge it twice. Look at the subscription first. If it renewed, reconcile the customer\'s own billing period (--customer-periods); if it ended, check whether the customer should still have access, and bill the usage by hand only if their terms make it billable. Usage dated before the line ended and sent after it is a separate finding.',
  },
  invoice_quantity: {
    label: 'invoices bill a different quantity from what the provider counted',
    one: 'invoice bills a different quantity from what the provider counted',
    advice: 'Usage may have changed after the invoice was finalized, or the invoice includes adjustments. Check the invoice lines.',
  },
  usage_price: {
    label: 'invoices charge a different price from the plan',
    one: 'invoice charges a different price from the plan',
    advice: 'The price in the billing system differs from your plan: a stale price, a changed tier or a missing allowance. Run `kirbege drift` and correct the price or the plan.',
  },
  unbilled_overage: {
    label: 'customers used more than their allowance with no usage charge',
    one: 'customer used more than the allowance with no usage charge',
    advice: 'The usage price is missing from the customer\'s subscription, or set to zero.',
  },
  minimum: {
    label: 'invoices top up to the minimum charge differently from the plan',
    one: 'invoice tops up to the minimum charge differently from the plan',
    advice: 'Check the minimum (commitment) on the subscription against the plan\'s minimumCharge. A minimum charged as an ordinary fee shows up here as missing.',
  },
  usage_stopped: {
    label: 'customers still invoiced had usage before and none recorded now',
    one: 'customer still invoiced had usage before and none recorded now',
    advice: 'Check whether the customer stopped using the product. If not, their usage stopped being recorded or sent: find where, send what is missing before the invoice closes, and add a test for that path.',
  },
  credit_overapplied: {
    label: 'invoices used more prepaid credit than the customer had',
    one: 'invoice used more prepaid credit than the customer had',
    advice: 'Check the customer\'s credit grants and balance with the provider: a grant you do not know about explains it; otherwise the usage beyond the balance was given away.',
  },
  credit_not_applied: {
    label: 'customers paid for usage their prepaid credit should have covered',
    one: 'customer paid for usage their prepaid credit should have covered',
    advice: 'Check which prices the credit applies to and whether it was active: if it should have applied, credit the customer the difference.',
  },
  credit_held_back: {
    label: 'customers paid for usage while holding prepaid credit the provider did not use',
    one: 'customer paid for usage while holding prepaid credit the provider did not use',
    advice: 'The provider\'s rules kept the credit from this invoice: another currency, an effective date after the period, or a grant limited to other prices. If the credit was meant for this usage, correct the grant and credit the customer; if it was meant for later, nothing is owed.',
  },
  commitment_shortfall: {
    label: 'commitments ended with a true-up that does not match what was unused',
    one: 'commitment ended with a true-up that does not match what was unused',
    advice: 'A minimum-spend commitment ended below its amount: the shortfall should be billed as a true-up. Check the commitment and its invoice schedule (not set to skip invoicing), then bill or correct the true-up.',
  },
  credit_note: {
    label: 'customers were credited on credit notes after their invoice was issued',
    one: 'customer was credited on a credit note after their invoice was issued',
    advice: 'A credit note gives money back after the invoice. If it corrects an over-billing in this report, that finding is settled; if it was goodwill, nothing to do; if nobody can say why it was issued, find out who issues them. Shown to investigate, never counted as exposure.',
  },
  wrong_discount: {
    label: 'invoices discount differently from the agreed terms',
    one: 'invoice discounts differently from the agreed terms',
    advice: 'Compare the coupon or discount on the customer\'s subscription with the agreed percentage, and what it applies to.',
  },
  base_fee: {
    label: 'invoices charge a different base fee from the plan',
    one: 'invoice charges a different base fee from the plan',
    advice: 'Check the subscription\'s fixed price against the plan.',
  },
};

const EVENT_LEVEL_CAUSES = new Set(['billed_next_period', 'billed_from_previous_period', 'never_sent', 'retry_new_identifier', 'resent_after_window', 'wrong_quantity', 'wrong_value', 'identifier_mismatch', 'not_in_ledger', 'billed_non_billable', 'shared_identifier', 'late_not_invoiced']);

/**
 * Whether a cause's findings are one per usage event. Its group is then counted in events ("24 events … across 3
 * customers"), not in customers. The CLI and the hub both title groups, so both ask here.
 */
export function isEventLevelCause(cause: string): boolean {
  return cause.startsWith('dropped:') || EVENT_LEVEL_CAUSES.has(cause);
}

export function causeInfo(cause: string): CauseInfo {
  if (CAUSES[cause]) return CAUSES[cause]!;
  if (cause.startsWith('dropped:')) {
    const rest = cause.slice('dropped:'.length);
    const stripe = /^rejected:stripe:(.+)$/.exec(rest);
    if (stripe) {
      const info = STRIPE_METER_ERROR_CODES[stripe[1]!];
      return {
        label: `events were rejected by Stripe: ${info?.label ?? stripe[1]}`,
        one: `event was rejected by Stripe: ${info?.label ?? stripe[1]}`,
        advice: `${info?.advice ?? 'Stripe\'s error report gives the reason on each finding.'} Stripe's advice is to correct and resend invalid events; the corrections pack lists them.`,
      };
    }
    const http = /^rejected:(?:http:(\d+)|send:(rejected|failed))$/.exec(rest);
    if (http) {
      const what = http[1] ? `HTTP ${http[1]}` : http[2] === 'failed' ? 'no answer' : 'refused';
      // A 429 says nothing was wrong with the event, and that it was not taken. A 5xx, a timeout or a conflict does not say.
      const status = http[1] ? Number(http[1]) : null;
      const notTheEvent = status === 429;
      const unsettled = status === null ? http[2] === 'failed' : status >= 500 || status === 408 || status === 409;
      if (unsettled) return {
        label: status === null ? 'events got no answer when sent' : `events were answered with an error when sent (${what})`,
        one: status === null ? 'event got no answer when sent' : `event was answered with an error when sent (${what})`,
        advice: 'Your send log records an error and no later send that got through, and an error like this does not say whether the event was counted: the provider may have taken it and failed to answer. Compare with what the provider counted before sending or billing anything: where its count is short by these events, the finding is confirmed, and they can be sent again under the same identifiers. Make the sender keep what failed and retry it under the same identifier, instead of only logging it.',
      };
      return {
        label: `events were refused by the provider when sent (${what})`,
        one: `event was refused by the provider when sent (${what})`,
        advice: notTheEvent
          ? `Your send log records the provider's answer (it was limiting requests) and no later send that got through, so these were never counted. Nothing is wrong with the events: send them again under the same identifiers, dated when the usage happened, before the invoice closes; make the sender keep what failed and retry it instead of only logging it.`
          : 'Your send log records the provider\'s error response, so these were never counted. Read the error on each finding (often a customer ID that does not exist there), fix it and send the events again before the invoice closes; make the sender alert on 4xx responses instead of only logging them.',
      };
    }
    return DROPPED_CAUSES[rest] ?? DROPPED_CAUSES[rest.split(':')[0]!] ?? {
      label: `events were sent but the provider would not count them (${rest.replace(':', ': ')})`,
      one: `event was sent but the provider would not count it (${rest.replace(':', ': ')})`,
      advice: 'The provider\'s rules reject these events; the evidence on each finding says why. Fix the event before sending it again.',
    };
  }
  return { label: `findings (${cause})`, advice: '' };
}

/**
 * docs/causes.md: every cause in this file, as the reference page. Generated, so the page cannot drift from what a
 * report says; `npm run provenance` rewrites it and a test fails when it is stale.
 */
export function causesMarkdown(): string {
  const cell = (t: string) => t.replace(/\|/g, '\\|');
  const sentence = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
  const rows = (table: Record<string, CauseInfo>, prefix: string) => Object.entries(table)
    .map(([key, c]) => `| \`${prefix}${key}\` | ${cell(sentence(c.label))} | ${cell(c.advice)} |`);
  return [
    '# Causes',
    '',
    '<!-- Generated from packages/core/src/causes.ts by `npm run provenance`. Do not edit by hand. -->',
    '',
    'One bug usually produces many findings. `kirbege assure` groups findings by what produced them, and the report',
    'leads with the groups. This page lists every cause: its name in the JSON report (`cause` on a finding, `groups` on',
    'the report), the title a group gets, and the advice printed with it. A cause says what the inputs show, not how',
    'sure the finding is: each finding carries its own confidence (`confirmed`, `potential` or `investigate`).',
    '',
    '## Events the provider received and did not count',
    '',
    'Named `dropped:<reason>`. A reason may carry more detail after it (`dropped:rejected:stripe:<code>` for an event',
    'Stripe reported as invalid, `dropped:rejected:http:<status>` for a refusal your send log recorded).',
    '',
    '| Cause | A group reads "N …" | Advice |',
    '|---|---|---|',
    ...rows(DROPPED_CAUSES, 'dropped:'),
    '',
    '## Every other cause',
    '',
    '| Cause | A group reads "N …" | Advice |',
    '|---|---|---|',
    ...rows(CAUSES, ''),
    '',
  ].join('\n');
}
