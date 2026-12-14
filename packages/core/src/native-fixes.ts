/**
 * Each provider's own tools for correcting usage or an invoice, named so that recovery advice and the corrections
 * pack point at the fix the provider itself offers. Kirbege never calls any of them: a person reads the advice,
 * or a file from the corrections pack, and applies it in the provider.
 *
 * Every entry is taken from the provider's documentation on the date given and has not been run against the
 * provider (basis "docs", as in providers-matrix.ts). The limits are the documented ones; an account may differ.
 */
import { providerName } from './labels.js';

export interface NativeFix {
  /** Stable key, e.g. orb.backfill. */
  id: string;
  name: string;
  /** What it does, in one sentence. */
  what: string;
  /** The documented limits a person must know before using it. */
  limits: string[];
  ref: string;
  /** The day the documentation was read. */
  checked: string;
}

export const ORB_BACKFILL_MAX_DAYS = 31;
export const ORB_DEFAULT_GRACE_HOURS = 12;
export const ORB_INGEST_BATCH = 500;
export const METRONOME_PREVIEW_MAX_EVENTS = 500;

export const NATIVE_FIXES: Readonly<Record<string, readonly NativeFix[]>> = {
  stripe: [
    {
      id: 'stripe.cancel', name: 'Meter event adjustment (cancel)',
      what: 'Cancels one meter event by its identifier, so it is left off the invoice.',
      limits: ['Only within 24 hours of Stripe receiving the event.', 'Usage already on a finalized invoice is not corrected.'],
      ref: 'https://docs.stripe.com/billing/subscriptions/usage-based/meters/configure', checked: '2026-12-09',
    },
    {
      id: 'stripe.invoice_revision', name: 'Invoice revision',
      what: 'Replaces a finalized invoice with a corrected copy: Stripe makes a draft copy to edit, and voids the original when the revision is finalized.',
      limits: [
        'Only an invoice that is open or uncollectible; not a paid or void one, and not one with a credit note.',
        'For subscription invoices it is in public preview: the subscription must use flexible billing mode and the invoice send_invoice collection, and in live mode the Billing plan must include it.',
        'Stripe\'s documentation does not say whether a metered line\'s quantity can be changed in a revision: plan on adding or crediting the amount as an invoice item on the revision.',
      ],
      ref: 'https://docs.stripe.com/invoicing/invoice-edits', checked: '2026-12-10',
    },
  ],
  metronome: [
    {
      id: 'metronome.preview_events', name: 'Preview events',
      what: 'Returns the draft invoices a customer would have with a set of events added, without ingesting them: a way to price a correction before sending it.',
      limits: [
        `At most ${METRONOME_PREVIEW_MAX_EVENTS} events per request, 8 requests a second.`,
        'Not for customers on SQL billable metrics (the request is refused).',
        'In merge mode an event whose transaction_id Metronome already has (in the last 34 days) is not counted again.',
      ],
      ref: 'https://docs.metronome.com/api-reference/invoices/preview-events', checked: '2026-12-10',
    },
    {
      id: 'metronome.void_regenerate', name: 'Void and regenerate',
      what: 'A finalized invoice can be voided and regenerated, so it is rated again with the usage Metronome now has.',
      limits: ['Usage older than 34 days is not accepted at ingest, so it cannot be added this way.'],
      ref: 'https://docs.metronome.com/guides/implement-metronome/core-concepts/how-invoicing-works', checked: '2026-12-10',
    },
    {
      id: 'metronome.unbillable_rules', name: 'Unbillable invoice rules',
      what: 'Rules on a customer\'s billing provider configuration that hold matching invoices back: they still finalize in Metronome, marked unbillable, but are not sent to the billing provider until someone sends them.',
      limits: [
        'A rule matches by invoice type (usage or scheduled) and an optional maximum amount, not one chosen invoice.',
        'Set through the API for Stripe-connected accounts, and enabled by Metronome on request.',
      ],
      ref: 'https://docs.metronome.com/guides/customers-billing/manage-customers/manage-unbillable-invoices', checked: '2026-12-10',
    },
  ],
  orb: [
    {
      id: 'orb.backfill', name: 'Backfill',
      what: 'Adds events older than the grace period for reporting usage: create a backfill for a timeframe, ingest the events with its ID, then close it. Orb reflects the usage in invoice amounts once it is closed.',
      limits: [
        `A backfill covers at most ${ORB_BACKFILL_MAX_DAYS} days by default.`,
        'replace_existing_events defaults to true, which replaces every existing event in the timeframe: the files Kirbege writes set it to false, so events are only added.',
        'Idempotency keys in a backfill are not compared with events sent the normal way: a backfilled event that did arrive earlier is counted twice. A backfill can be reverted.',
        'An issued invoice does not change. For a customer on the credit ledger, Orb advises against backfilling before the current billing period.',
      ],
      ref: 'https://docs.withorb.com/events-and-metrics/reporting-errors', checked: '2026-12-10',
    },
    {
      id: 'orb.amend', name: 'Amend event',
      what: 'Replaces one event, found by its idempotency key, with a corrected one; the original is archived.',
      limits: [
        'The amendment replaces the whole event: every property must be given again. The timestamp and the customer cannot change.',
        'Only for an event in the customer\'s current billing period, or within the grace period of the one before.',
        'By default at most 100 amendments per customer in 100 days; beyond that, use a backfill.',
      ],
      ref: 'https://docs.withorb.com/api-reference/event/amend-event', checked: '2026-12-10',
    },
    {
      id: 'orb.deprecate', name: 'Deprecate event',
      what: 'Marks one event, found by its idempotency key, as ignored for billing.',
      limits: [
        'Only for an event in the customer\'s current billing period, or within the grace period of the one before; never for a period already invoiced.',
        'By default at most 100 per customer in 100 days.',
        'A deprecated event\'s idempotency key cannot be used again.',
      ],
      ref: 'https://docs.withorb.com/api-reference/event/deprecate-event', checked: '2026-12-10',
    },
  ],
};

export const nativeFixes = (provider?: string | null): readonly NativeFix[] => NATIVE_FIXES[provider ?? ''] ?? [];

/**
 * One sentence for recovery advice when the period's invoice is already finalized: the provider's own way to
 * correct that invoice, with the limit that decides whether it applies. Undefined when the provider has none
 * that fits: Metronome's regeneration rates usage that arrived late, so it is named for under-billing only (it
 * cannot take a counted event out).
 */
export function closedInvoiceNote(provider: string | null | undefined, direction: 'under' | 'over'): string | undefined {
  if (provider === 'stripe') return 'If the period\'s invoice is still open (not paid or void), Stripe can instead replace it with a revised invoice that carries the correction; for subscription invoices, revisions are in public preview and need flexible billing mode with send_invoice collection.';
  if (provider === 'metronome' && direction === 'under') return 'Metronome can instead void and regenerate the finalized invoice, which rates it again with the usage it has now (usage older than 34 days cannot be added).';
  return undefined;
}

/** The "provider's own tools" section of CORRECTIONS.md. Empty for a provider with none listed. */
export function nativeFixesMarkdown(provider?: string | null): string[] {
  const fixes = nativeFixes(provider);
  if (!fixes.length) return [];
  const out = [`## ${providerName(provider)}'s own tools`, '', `Taken from ${providerName(provider)}'s documentation, not run by Kirbege. Kirbege uses none of them: you do.`, ''];
  for (const f of fixes) {
    out.push(`- **${f.name}.** ${f.what}`);
    for (const l of f.limits) out.push(`  - ${l}`);
    out.push(`  - Documentation (read ${f.checked}): ${f.ref}`);
  }
  out.push('');
  return out;
}
