/**
 * Charges no plan prices: an invoice item, a one-off invoice, an amount on a later invoice. Usage that came too late for
 * its invoice is billed that way, and then neither the count nor the invoice it was missing from changes: the next run
 * finds it again. Where one comes to exactly what is missing it may be for it, so nothing more may be due; another
 * amount is named, for the reader to rule out (as `kirbege scan` does, packages/stripe/src/scan.ts). 2026-12-17 review.
 */
import type { Evidence } from '../assurance.js';
import { parseTimestamp } from '../meter.js';
import { addMinor } from '../minor.js';
import type { EngineContext } from './context.js';
import { isOpen, openState, type OpenState } from './repeats.js';

export interface ByHand { invoice: string; line: string; amountMinor: number; description?: string; /** On an invoice that is not final yet: "a draft" or "pending". */ open?: OpenState; /** On an invoice made after the period. */ since: boolean; /** The provider says it was added by hand or by API. */ oneOff: boolean }

export function chargesByHand(ctx: EngineContext): Map<string, ByHand[]> {
  const out = new Map<string, ByHand[]>();
  for (const inv of ctx.input.invoices ?? []) {
    if (inv.currency !== ctx.currency) continue;
    for (const l of inv.lines) {
      if (l.kind !== 'other' || l.amountMinor <= 0 || l.origin === 'subscription' || l.unmatchedUsage || l.amountUnit) continue;
      const since = [inv.period.start, l.period?.start].some((t) => t !== undefined && parseTimestamp(t)! >= ctx.end);
      const oneOff = l.origin === 'one_off';
      out.set(inv.customer, [...(out.get(inv.customer) ?? []), { invoice: inv.id, line: l.id, amountMinor: l.amountMinor, ...(l.description ? { description: l.description } : {}), ...(isOpen(inv) ? { open: openState(inv) } : {}), since, oneOff }]);
    }
  }
  return out;
}

const sum = (xs: { amountMinor: number }[]) => xs.reduce((s, x) => addMinor(s, x.amountMinor), 0);

/**
 * The charges that come to exactly one of these amounts: one of them, all on one invoice, or all together. (On the period's
 * own invoice, a line whose origin nobody states is as a rule a product they buy beside the usage: not one of all.)
 */
export function comesTo(charges: ByHand[], amounts: number[]): ByHand[] | null {
  const invoices = [...new Set(charges.map((c) => c.invoice))].map((id) => charges.filter((c) => c.invoice === id));
  return [...charges.map((c) => [c]), ...invoices, charges.filter((c) => c.since || c.oneOff)].find((some) => some.length > 0 && amounts.includes(sum(some))) ?? null;
}

const named = (ctx: EngineContext, c: ByHand) => `${ctx.toMajor(c.amountMinor)} ${ctx.currency.toUpperCase()} on ${c.open === 'a draft' ? 'draft ' : c.open ? 'pending ' : ''}invoice ${c.invoice}${c.description ? ` ("${c.description.slice(0, 80)}")` : ''}`;
export const listed = (ctx: EngineContext, charges: ByHand[]): string => `${charges.slice(0, 3).map((c) => named(ctx, c)).join(', ')}${charges.length > 3 ? `, and ${charges.length - 3} more` : ''}`;

/** Cited apart from the lines compared, by which a hub tells that two findings are about the same money. */
export const chargeEvidence = (ctx: EngineContext, charges: ByHand[]): Evidence[] => charges.slice(0, 3).map((c) => ({
  kind: 'charge_since', ref: `${c.invoice}/${c.line}`, detail: `charged apart from the plan${c.open === 'a draft' ? ', on a draft' : c.open ? ', on a pending invoice' : ''}: ${ctx.toMajor(c.amountMinor)} ${ctx.currency.toUpperCase()}${c.description ? ` ("${c.description.slice(0, 80)}")` : ''}`,
}));
