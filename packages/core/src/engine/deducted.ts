/** What came off an invoice, in one place: the facts of a customer (facts.ts) and a run split by value (dimensions.ts) read it alike. */
import type { NormalizedInvoice, NormalizedInvoiceLine } from '../assurance.js';
import { addMinor } from '../minor.js';

export function deducted(lines: NormalizedInvoiceLine[]): NonNullable<NormalizedInvoice['offWhole']> {
  const total = (of: (l: NormalizedInvoiceLine) => boolean) => lines.reduce((s, l) => (of(l) ? addMinor(s, l.amountMinor) : s), 0);
  // Some providers write a discount as a line of no kind Kirbege knows.
  return { discountMinor: total((l) => l.kind === 'discount' || (l.kind === 'other' && l.amountMinor < 0)), creditMinor: total((l) => l.kind === 'credit') };
}
