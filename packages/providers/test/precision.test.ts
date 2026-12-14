/**
 * Where providers' amounts become numbers: a value a JavaScript number cannot hold exactly (past 2^53 - 1 minor
 * units) is refused there, so nothing rounded reaches the comparison.
 */
import { describe, expect, it } from 'vitest';
import { MinorUnitRangeError } from '@kirbege/core';
import { normalizeMetronomeInvoice, type MetronomeInvoice } from '@kirbege/metronome';
import { chargeMinor, normalizeStripeInvoice, type StripeInvoice } from '@kirbege/stripe';
import { currencyDigits, toMinor } from '../src/http.js';

const MAX = Number.MAX_SAFE_INTEGER;

describe('decimal amounts to minor units (Orb, OpenMeter)', () => {
  it('converts by the currency\'s own minor unit: none for yen, three for dinar', () => {
    expect([currencyDigits('usd'), currencyDigits('JPY'), currencyDigits('kwd'), currencyDigits('bhd'), currencyDigits('krw')]).toEqual([2, 0, 3, 3, 0]);
    expect(toMinor('12.50', 2)).toBe(1250);
    expect(toMinor('-12.50', 2)).toBe(-1250);
    expect(toMinor('1250', 0)).toBe(1250);
    expect(toMinor('1.234', 3)).toBe(1234);
    expect(toMinor('0.1', 2)).toBe(10); // 0.1 * 100 in floating point is 10.000000000000002
    expect(toMinor('1.15', 2)).toBe(115); // and 1.15 * 100 is 114.99999999999999
  });

  it('an amount finer than the minor unit is not an amount in minor units', () => {
    expect(toMinor('12.505', 2)).toBeNull();
    expect(toMinor('0.5', 0)).toBeNull();
    expect(toMinor('1.2345', 3)).toBeNull();
  });

  it('is exact up to Number.MAX_SAFE_INTEGER and an error one unit past it', () => {
    expect(toMinor('90071992547409.91', 2)).toBe(MAX);
    expect(toMinor('-90071992547409.91', 2)).toBe(-MAX);
    expect(toMinor('9007199254740991', 0)).toBe(MAX);
    expect(toMinor('9007199254740.991', 3)).toBe(MAX);
    expect(() => toMinor('90071992547409.92', 2)).toThrow(MinorUnitRangeError);
    expect(() => toMinor('9007199254740992', 0)).toThrow(/9007199254740992 minor units is outside/);
    expect(() => toMinor('9007199254740.992', 3)).toThrow(MinorUnitRangeError);
    expect(() => toMinor('1e30', 2)).toThrow(MinorUnitRangeError);
  });
});

describe('integer amounts from JSON (Stripe, Metronome)', () => {
  const JAN = 1767225600, FEB = 1769904000;
  const stripeInvoice = (amount: number): StripeInvoice => ({
    id: 'in_1', customer: 'cus_a', currency: 'usd', status: 'paid', total: amount, period_start: JAN, period_end: FEB,
    lines: { data: [{ id: 'il_1', amount, currency: 'usd', period: { start: JAN, end: FEB }, quantity: 1 } as never], has_more: false },
  });

  it('a Stripe line at the limit is kept; one past it stops the run instead of being compared rounded', () => {
    const ok = normalizeStripeInvoice(stripeInvoice(MAX), stripeInvoice(MAX).lines.data, []);
    expect(ok.invoice.lines[0]!.amountMinor).toBe(MAX);
    expect(ok.invoice.totalMinor).toBe(MAX);
    // What JSON.parse makes of 9007199254740993 in a response body.
    const rounded = (JSON.parse('{"amount":9007199254740993}') as { amount: number }).amount;
    expect(() => normalizeStripeInvoice(stripeInvoice(rounded), stripeInvoice(rounded).lines.data, [])).toThrow(MinorUnitRangeError);
    // Two lines that each fit and together do not.
    const two = stripeInvoice(MAX);
    two.lines.data.push({ ...two.lines.data[0]!, id: 'il_2', amount: 1 });
    expect(() => normalizeStripeInvoice(two, two.lines.data, [])).toThrow(/9007199254740992/);
  });

  it('a Stripe scan prices a quantity exactly or not at all', () => {
    const price = { id: 'price_1', currency: 'usd', billing_scheme: 'per_unit', unit_amount_decimal: '1', recurring: { usage_type: 'metered' } } as never;
    expect(chargeMinor(price, String(MAX))).toBe(MAX);
    expect(() => chargeMinor(price, '9007199254740992')).toThrow(/exceeds the exactly representable range|outside the range/);
  });

  it('a Metronome invoice with an amount past the limit is not compared, and says why', () => {
    const USD = { id: 'usd', name: 'USD (cents)' };
    const inv = (total: number): MetronomeInvoice => ({ id: 'inv_1', customer_id: 'c', status: 'FINALIZED', total, credit_type: USD, line_items: [{ name: 'API calls', type: 'usage', product_id: 'p', quantity: 1, total, credit_type: USD } as never] });
    expect(normalizeMetronomeInvoice(inv(MAX), 'cus_a', []).invoice?.totalMinor).toBe(MAX);
    const over = normalizeMetronomeInvoice(inv(MAX + 1), 'cus_a', []);
    expect(over.invoice).toBeNull();
    expect(over.warnings[0]).toMatch(/above 9007199254740991 cents, too large to read exactly; it is not compared/);
  });
});
