/**
 * Amounts at the edge of what a JavaScript number holds exactly (2^53 - 1 minor units). The engine works in decimals
 * and gives amountMinor and totalMinor as numbers: it must give them exactly or refuse, never round.
 */
import { describe, expect, it } from 'vitest';
import { calculateInvoice, PricingError, type PricingModel } from '../src/index.js';

const MAX = Number.MAX_SAFE_INTEGER; // 9007199254740991
const perUnit = (unitPrice: string, extra: Partial<PricingModel> = {}): PricingModel => ({ currency: 'usd', usage: { type: 'per_unit', unitPrice }, ...extra });

describe('the exact range of minor units', () => {
  it('a total of exactly Number.MAX_SAFE_INTEGER minor units is returned to the last unit', () => {
    const inv = calculateInvoice(perUnit('0.01'), { usage: String(MAX) });
    expect(inv.totalMinor).toBe(MAX);
    expect(inv.total).toBe('90071992547409.91');
    expect(inv.lines[0]).toMatchObject({ amountMinor: MAX, amount: '90071992547409.91', exactAmount: '90071992547409.91' });
    expect(JSON.parse(JSON.stringify(inv))).toEqual(inv);
  });

  it('one minor unit more is refused, in a line and in a subtotal of lines that each fit', () => {
    expect(() => calculateInvoice(perUnit('0.01'), { usage: '9007199254740992' })).toThrow(/9007199254740992 minor units exceeds the exactly representable range/);
    // Base fee and usage fit separately; their sum does not.
    const model = perUnit('0.01', { baseFee: '0.01' });
    expect(() => calculateInvoice(model, { usage: String(MAX) })).toThrow(/Invoice subtotal: amount 9007199254740992 minor units exceeds/);
    expect(calculateInvoice(model, { usage: String(MAX - 1) }).totalMinor).toBe(MAX);
    // A credit cannot bring an unrepresentable subtotal back into range unnoticed.
    expect(() => calculateInvoice(model, { usage: String(MAX), credits: '0.01' })).toThrow(PricingError);
  });

  it('a whole number given as a number is refused once it is past the exact range; the same value as a string is priced exactly', () => {
    const tiny = perUnit('0.000001'); // 9007199254740993 units -> 9007199254.740993 -> 900719925474 minor units
    expect(() => calculateInvoice(tiny, { usage: MAX + 1 })).toThrow(/usage is 9007199254740992, a whole number too large to be exact as a number.*pass the exact value as a decimal string/);
    // 9007199254740993 is already 9007199254740992 once JavaScript has read it as a number: that is why it is refused.
    const read = (JSON.parse('{"usage":9007199254740993}') as { usage: number }).usage;
    expect(read).toBe(9007199254740992);
    expect(() => calculateInvoice(tiny, { usage: read })).toThrow(PricingError);
    expect(() => calculateInvoice(perUnit('1', { includedUnits: 2 ** 60 }), { usage: 1 })).toThrow(/includedUnits is 1152921504606847000, a whole number too large/);
    expect(() => calculateInvoice({ currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 1e17, unitPrice: '1' }, { upTo: 'inf', unitPrice: '1' }] } }, { usage: 1 })).toThrow(/usage\.tiers\[0\]\.upTo/);
    const exact = calculateInvoice(tiny, { usage: '9007199254740993' });
    expect(exact).toMatchObject({ totalUsage: '9007199254740993', totalMinor: 900719925474, total: '9007199254.74' });
    expect(exact.lines[0]!.exactAmount).toBe('9007199254.740993');
    // Numbers within the exact range, whole or fractional, are taken as before.
    expect(calculateInvoice(tiny, { usage: MAX }).lines[0]!.exactAmount).toBe('9007199254.740991');
    expect(calculateInvoice(perUnit('0.10'), { usage: 0.1 }).lines[0]!.exactAmount).toBe('0.01');
  });

  it('usage is never negative, so no amount but a credit line is: a credit at the limit is exact too', () => {
    expect(() => calculateInvoice(perUnit('1'), { usage: -1 })).toThrow(/must not be negative/);
    const inv = calculateInvoice(perUnit('0.01'), { usage: String(MAX), credits: '90071992547409.91' });
    expect(inv.lines.at(-1)).toMatchObject({ kind: 'credit', amountMinor: -MAX });
    expect(inv.totalMinor).toBe(0);
  });
});

describe('currencies with other minor units', () => {
  it('a zero-decimal currency (JPY): the minor unit is the yen, and the limit is in yen', () => {
    const jpy: PricingModel = { currency: 'jpy', minorUnitDigits: 0, usage: { type: 'per_unit', unitPrice: '0.5' } };
    expect(calculateInvoice(jpy, { usage: 3 })).toMatchObject({ total: '2', totalMinor: 2 }); // 1.5 yen, half up
    expect(calculateInvoice(jpy, { usage: 1001 })).toMatchObject({ total: '501', totalMinor: 501 });
    expect(calculateInvoice({ ...jpy, usage: { type: 'per_unit', unitPrice: '1' } }, { usage: String(MAX) })).toMatchObject({ total: '9007199254740991', totalMinor: MAX });
    expect(() => calculateInvoice({ ...jpy, usage: { type: 'per_unit', unitPrice: '1' } }, { usage: '9007199254740992' })).toThrow(/exceeds the exactly representable range/);
  });

  it('a price of 0.00002 a unit (two cents a thousand): per unit, in tiers and in yen, each worked out by hand', () => {
    const usd = (usage: number) => { const inv = calculateInvoice(perUnit('0.00002'), { usage }); return [inv.lines[0]!.exactAmount, inv.total, inv.totalMinor]; };
    expect(usd(1)).toEqual(['0.00002', '0.00', 0]);
    expect(usd(249)).toEqual(['0.00498', '0.00', 0]);
    expect(usd(250)).toEqual(['0.005', '0.01', 1]); // half a cent, half up
    expect(usd(1_234_567)).toEqual(['24.69134', '24.69', 2469]);
    expect(usd(12_345_678_901)).toEqual(['246913.57802', '246913.58', 24_691_358]);
    // The first million at 0.00002, the rest at 0.00001: each tier's line is rounded on its own.
    const tiers: PricingModel = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: 1_000_000, unitPrice: '0.00002' }, { upTo: 'inf', unitPrice: '0.00001' }] } };
    const tiered = (usage: number) => { const inv = calculateInvoice(tiers, { usage }); return [inv.lines.map((l) => l.exactAmount), inv.total, inv.totalMinor]; };
    expect(tiered(1_500_000)).toEqual([['20', '5'], '25.00', 2500]);
    expect(tiered(1_000_499)).toEqual([['20', '0.00499'], '20.00', 2000]);
    expect(tiered(1_000_500)).toEqual([['20', '0.005'], '20.01', 2001]);
    // Yen has no minor unit: half a yen is the tie.
    const jpy = (usage: number, rounding?: PricingModel['rounding']) => calculateInvoice({ currency: 'jpy', minorUnitDigits: 0, usage: { type: 'per_unit', unitPrice: '0.00002' }, ...(rounding ? { rounding } : {}) }, { usage });
    expect(jpy(24_999)).toMatchObject({ total: '0', totalMinor: 0 });
    expect(jpy(25_000)).toMatchObject({ total: '1', totalMinor: 1 });
    expect(jpy(1_234_567)).toMatchObject({ total: '25', totalMinor: 25 });
    expect([jpy(25_000, 'half_even').totalMinor, jpy(75_000, 'half_even').totalMinor]).toEqual([0, 2]);
  });

  it('a three-decimal currency (KWD): the minor unit is the fils, and the limit comes a thousand times sooner', () => {
    const kwd: PricingModel = { currency: 'kwd', minorUnitDigits: 3, usage: { type: 'per_unit', unitPrice: '0.0015' } };
    expect(calculateInvoice(kwd, { usage: 1 })).toMatchObject({ total: '0.002', totalMinor: 2 }); // 1.5 fils, half up
    expect(calculateInvoice(kwd, { usage: 1000 })).toMatchObject({ total: '1.500', totalMinor: 1500 });
    const one: PricingModel = { ...kwd, usage: { type: 'per_unit', unitPrice: '0.001' } };
    expect(calculateInvoice(one, { usage: String(MAX) })).toMatchObject({ total: '9007199254740.991', totalMinor: MAX });
    expect(() => calculateInvoice(one, { usage: '9007199254740992' })).toThrow(/exceeds the exactly representable range/);
    expect(calculateInvoice({ ...kwd, rounding: 'half_even' }, { usage: 1 }).totalMinor).toBe(2);
    expect(calculateInvoice({ ...kwd, rounding: 'half_even' }, { usage: 3 }).totalMinor).toBe(4); // 4.5 fils to the even 4
  });

  it('ordinary amounts are what they were', () => {
    const graduated: PricingModel = { currency: 'usd', baseFee: '49', minimumCharge: '100', usage: { type: 'graduated', tiers: [{ upTo: 100_000, unitPrice: '0' }, { upTo: 1_000_000, unitPrice: '0.001' }, { upTo: 'inf', unitPrice: '0.0008' }] } };
    expect(calculateInvoice(graduated, { usage: 1_500_000, credits: '10.50' })).toMatchObject({ subtotal: '1349.00', creditsApplied: '10.50', total: '1338.50', totalMinor: 133850 });
    expect(calculateInvoice(graduated, { usage: 100_500 })).toMatchObject({ subtotal: '100.00', totalMinor: 10000 });
    expect(calculateInvoice(perUnit('0.0000001'), { usage: 12_345_678 })).toMatchObject({ total: '1.23', totalMinor: 123 });
  });
});
