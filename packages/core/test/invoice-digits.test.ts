import { describe, expect, it } from 'vitest';
import type { NormalizedInvoice } from '../src/index.js';
import { invoiceInDigits } from '../src/invoice-digits.js';

describe('an invoice in a currency the provider writes with other decimals than the plan', () => {
  // 1,000 Icelandic kronur are 100000 to Stripe.
  const inv: NormalizedInvoice = { id: 'in_1', customer: 'a', period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, currency: 'isk', minorUnitDigits: 2, totalMinor: 100_000, creditNotesMinor: 20_000, refundedMinor: 30_000, source: 'stripe',
    lines: [{ id: 'l', kind: 'usage', quantity: '10', amountMinor: 100_000 }] };
  it('has every amount converted, what was credited and refunded too', () => {
    expect(invoiceInDigits(inv, 0)).toMatchObject({ minorUnitDigits: 0, totalMinor: 1000, creditNotesMinor: 200, refundedMinor: 300, lines: [{ amountMinor: 1000 }] });
    const { creditNotesMinor: _, refundedMinor: __, ...bare } = inv;
    expect(Object.keys(invoiceInDigits(bare, 0)).filter((k) => k === 'creditNotesMinor' || k === 'refundedMinor')).toEqual([]);
  });
  it('is refused where one does not fit', () => {
    expect(() => invoiceInDigits({ ...inv, refundedMinor: 30_001 }, 0)).toThrow('Invoice in_1 refunds');
  });
});
