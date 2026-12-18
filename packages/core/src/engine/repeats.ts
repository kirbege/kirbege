/**
 * Invoices that repeat one another, decided on the whole invoices and before anything is compared:
 *
 *   the same invoice twice in the input (two exports joined, a page read twice): it is one invoice, read once. Two
 *   different invoices under one ID are refused: nothing here can say which of them stands.
 *
 *   two invoices with the same lines: one bills the usage and the other is most likely a duplicate, which is reported on
 *   its own and left out of every other comparison. Unless the usage itself says they are two charges (below).
 *
 * A run that is split by value (dimensions.ts) decides this once, here, and hands the answer to each value's part: a part
 * sees only its own lines, where two different invoices can look alike.
 */
import type { AssuranceInput, NormalizedInvoice, NormalizedInvoiceLine, Period } from '../assurance.js';
import { ConfigError } from '../config.js';
import { parseTimestamp } from '../meter.js';
import { exactMinor } from '../minor.js';
import { D, inAnotherCurrency, pushTo } from './context.js';

/**
 * Invoice statuses that bill nobody (any provider, any case): withdrawn after it was issued, or never sent. Each
 * provider's reader leaves them out; an invoice given in a file says so here.
 */
const VOID_STATUSES = new Set(['void', 'voided', 'deleted', 'cancelled', 'canceled']);

/** Invoice statuses whose amounts can still change (any provider, any case). */
export const OPEN_STATUSES = new Set(['draft', 'pending']);

/** An invoice whose amounts can still change: a draft, or pending (Chargebee). The one test for it, everywhere. */
export const isOpen = (i: Pick<NormalizedInvoice, 'status'>): boolean => OPEN_STATUSES.has((i.status ?? '').trim().toLowerCase());

/** How a sentence says that an open invoice is not final: "still a draft", "still pending". */
export type OpenState = 'a draft' | 'pending';
export const openState = (i: Pick<NormalizedInvoice, 'status'>): OpenState => ((i.status ?? '').trim().toLowerCase() === 'pending' ? 'pending' : 'a draft');

/** What a duplicate-invoice match rests on: the invoices' own references (subscription, prices), or only their amounts. */
export type DuplicateBasis = 'identity' | 'amounts';

/** An invoice with the same lines as an earlier one of the customer. */
export interface InvoiceRepeat {
  id: string;
  of: string;
  basis: DuplicateBasis;
  /** Two charges after all: together they bill no more than was used. */
  bothStand: boolean;
}

const canonical = (inv: NormalizedInvoice): string => {
  const { source: _s, lines, ...head } = inv;
  const sorted = (o: object) => JSON.stringify(Object.entries(o).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)));
  return JSON.stringify([sorted({ ...head, period: [inv.period.start, inv.period.end] }), ...lines.map((l) => sorted({ ...l, quantity: l.quantity === undefined ? undefined : new D(l.quantity).toString(), period: l.period && [l.period.start, l.period.end] })).sort()]);
};

/**
 * Each invoice of a customer once, and none that was voided, with a line for the report on those the input held more than
 * once and on those left out. An ID that is void in one export and not in another is still two different invoices: refused.
 */
export function invoicesOnce(invoices: NormalizedInvoice[]): { invoices: NormalizedInvoice[]; warnings: string[] } {
  const seen = new Map<string, NormalizedInvoice>();
  const again = new Map<string, NormalizedInvoice>();
  const once: NormalizedInvoice[] = [];
  for (const inv of invoices) {
    const key = `${inv.customer}\u0000${inv.id}`;
    const first = seen.get(key);
    if (!first) { seen.set(key, inv); once.push(inv); continue; }
    if (canonical(first) !== canonical(inv)) {
      throw new ConfigError(`Invoice ${inv.id} for ${inv.customer} is given twice (${first.source === inv.source ? inv.source : `${first.source}, ${inv.source}`}) and the two are not the same: keep the one that stands, the latest export of it, and run again`);
    }
    again.set(key, inv);
  }
  const name = (i: NormalizedInvoice) => `${i.id} for ${i.customer}`;
  const some = (list: NormalizedInvoice[]) => `${list.length === 1 ? 'Invoice' : `${list.length} invoices:`} ${list.slice(0, 5).map(name).join(', ')}${list.length > 5 ? ', …' : ''} ${list.length === 1 ? 'is' : 'are'}`;
  const isVoid = (i: NormalizedInvoice) => VOID_STATUSES.has((i.status ?? '').trim().toLowerCase());
  const twice = [...again.values()].filter((i) => !isVoid(i));
  const voided = once.filter(isVoid);
  return {
    invoices: voided.length ? once.filter((i) => !isVoid(i)) : once,
    warnings: [
      ...(twice.length ? [`${some(twice)} in the input more than once, with the same content each time: read once. Two exports that overlap do this.`] : []),
      ...(voided.length ? [`${some(voided)} left out: void, which bills nobody.`] : []),
    ],
  };
}

/** The invoices with lines that belong to the period, per customer, each with only those lines. */
export function invoicesInPeriod(invoices: NormalizedInvoice[], start: number, end: number): Map<string, NormalizedInvoice[]> {
  const overlaps = (p: Period) => {
    const s = parseTimestamp(p.start);
    const e = parseTimestamp(p.end);
    return s !== null && e !== null && s < end && e > start;
  };
  const out = new Map<string, NormalizedInvoice[]>();
  for (const inv of invoices) {
    // One invoice can hold several periods (Stripe bills usage in arrears and fees in advance on the same
    // invoice), so lines with their own period are kept only when that period overlaps this one.
    const lines = inv.lines.filter((l) => overlaps(l.period ?? inv.period));
    if (lines.length === 0 && !(inv.lines.length === 0 && overlaps(inv.period))) continue;
    pushTo(out, inv.customer, { ...inv, lines });
  }
  return out;
}

/**
 * Customers invoiced for the period in another currency than the plan's, with why their price is not known: one price can
 * be sold in several, at an amount of its own in each, so what their usage is worth is not the plan's amount for it.
 */
export function pricedElsewhere(input: Pick<AssuranceInput, 'invoices' | 'period' | 'priceUnknown'>, currency: string): Record<string, string> {
  const start = parseTimestamp(input.period.start), end = parseTimestamp(input.period.end);
  const here = start === null || end === null ? [] : [...invoicesInPeriod((input.invoices ?? []).filter((i) => i.currency !== currency), start, end)];
  return { ...Object.fromEntries(here.map(([c, invs]) => [c, inAnotherCurrency(invs[0]!, currency)])), ...input.priceUnknown };
}

const isUsage = (l: NormalizedInvoiceLine) => l.kind === 'usage';

/**
 * An invoice that can be one of several for the same subscription and period: it bills usage, and no fee. Cut at a
 * spending threshold, each bills the next part of the usage. A base fee, a minimum or another fixed charge is due once,
 * so an invoice that repeats one is a duplicate, however little usage it bills.
 */
const billsUsageOnly = (inv: NormalizedInvoice): boolean => inv.lines.some((l) => isUsage(l) && (l.quantity === undefined ? l.amountMinor !== 0 : !new D(l.quantity).isZero()))
  && !inv.lines.some((l) => l.amountMinor > 0 && (l.kind === 'base_fee' || l.kind === 'minimum' || (l.kind === 'other' && !l.unmatchedUsage)));

/**
 * The same finalized invoice twice. "The same" means the same currency, the same subscription and, line for line, the
 * same kind, price, quantity, amount, period (the invoice's, where a line has none) and dimension. Two invoices that look
 * alike but bill different prices or
 * products (priceRef), or different subscriptions, are separate charges. When neither invoice names a subscription and no
 * usage line names its price, the match rests on amounts and periods alone: it still counts (reading both would report
 * the same money twice), and the finding and a warning say what it rests on.
 *
 * Both stand where the usage says they are two: billing usage only, and together no more than was used (`fits`), each
 * bills a part of it. Set aside, the second half would be a shortfall on an account that is billed in full.
 */
export function findRepeats(invoicesFor: Map<string, NormalizedInvoice[]>, fits: (customer: string, invoices: NormalizedInvoice[]) => boolean): Map<string, InvoiceRepeat[]> {
  const out = new Map<string, InvoiceRepeat[]>();
  for (const [c, invs] of invoicesFor) {
    const seen = new Map<string, NormalizedInvoice>();
    const repeats: { inv: NormalizedInvoice; of: NormalizedInvoice }[] = [];
    for (const i of invs) {
      if (isOpen(i) || !i.lines.some(isUsage)) continue;
      const sig = JSON.stringify([i.currency, i.subscription ?? null, ...i.lines.map((l) => JSON.stringify([l.kind, l.priceRef ?? null, l.quantity === undefined ? null : new D(l.quantity).toString(), exactMinor(l.amountMinor, `Invoice ${i.id} line ${l.id}`), (l.period ?? i.period).start, (l.period ?? i.period).end, l.dimension ?? null])).sort()]);
      const of = seen.get(sig);
      if (of) repeats.push({ inv: i, of }); else seen.set(sig, i);
    }
    const aside = new Set(repeats.map((r) => r.inv));
    for (const { inv, of } of repeats) {
      const bothStand = billsUsageOnly(inv) && fits(c, [...invs.filter((x) => !aside.has(x)), inv]);
      if (bothStand) aside.delete(inv);
      const identified = inv.subscription !== undefined || inv.lines.filter(isUsage).every((l) => l.priceRef !== undefined);
      pushTo(out, c, { id: inv.id, of: of.id, basis: identified ? 'identity' : 'amounts', bothStand });
    }
  }
  return out;
}

/** What the report says about them, beside the finding on each one set aside. */
export function repeatWarnings(repeats: Map<string, InvoiceRepeat[]>): string[] {
  return [...repeats].flatMap(([c, rs]) => rs.flatMap((r) => {
    if (r.bothStand) return [`Invoices ${r.of} and ${r.id} for ${c} are the same, line for line. Together they bill no more than was used, so both are compared, as two charges.`];
    if (r.basis === 'amounts') return [`Invoice ${r.id} is set aside as a possible duplicate of ${r.of} for ${c} on its amounts, quantities and periods alone: neither invoice names a subscription or the price of its usage lines. If they are separate charges, give the invoices a subscription or the lines a priceRef.`];
    return [];
  }));
}
