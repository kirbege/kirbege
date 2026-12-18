import { describe, expect, it } from 'vitest';
import type { ScanFinding, ScanResult } from '@kirbege/stripe';
import { billedMore, countsByConfidence, findingRows, money, overbilled, summaryTiles } from '../src/scan/present.js';

const finding = (over: Partial<ScanFinding>): ScanFinding => ({
  confidence: 'confirmed', customer: 'cus_1', invoice: 'in_1', invoiceUrl: 'https://dashboard.stripe.com/test/invoices/in_1', meter: 'mtr_1',
  period: { start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z' }, counted: '120', invoiced: '100', amountMinor: 200, currency: 'usd', why: 'late events', ...over,
});

const none = { confirmedUnderMinor: 0, potentialUnderMinor: 0, confirmedOverMinor: 0, potentialOverMinor: 0 };
const result = (findings: ScanFinding[], totals: ScanResult['totals'] = {}): ScanResult => ({
  scannedFrom: '2026-09-01T00:00:00.000Z', scannedTo: '2026-12-01T00:00:00.000Z', invoices: 3, lines: 4, compared: 4, notCompared: 0, findings, totals, skipped: [], requests: 12, mode: 'test',
});

describe('money', () => {
  it('formats minor units exactly, with the currency\'s own digits', () => {
    expect(money(123456, 'usd')).toBe('1,234.56 USD');
    expect(money(5, 'usd')).toBe('0.05 USD');
    expect(money(-200, 'eur')).toBe('−2.00 EUR');
    expect(money(1500, 'jpy')).toBe('1,500 JPY');
    expect(money(1234, 'kwd')).toBe('1.234 KWD');
  });
});

describe('summary', () => {
  it('keeps confirmed and potential apart and never adds them', () => {
    const r = result([finding({}), finding({ confidence: 'potential', amountMinor: 300 })], { usd: { ...none, confirmedUnderMinor: 200, potentialUnderMinor: 300 } });
    const tiles = summaryTiles(r);
    expect(tiles.find((t) => t.label.startsWith('Confirmed'))!.value).toBe('2.00 USD');
    expect(tiles.find((t) => t.label.startsWith('Potential'))!.value).toBe('3.00 USD');
    expect(tiles.map((t) => t.value)).not.toContain('5.00 USD');
    expect(tiles.find((t) => t.label.startsWith('Potential'))!.note).toBe('Not added to confirmed');
  });

  it('says None when a kind has no amount, and shows each currency on its own', () => {
    const r = result([], { usd: { ...none, confirmedUnderMinor: 100 }, eur: { ...none, confirmedUnderMinor: 250 } });
    const tiles = summaryTiles(r);
    expect(tiles.find((t) => t.label.startsWith('Confirmed'))!.value).toBe('2.50 EUR · 1.00 USD');
    expect(tiles.find((t) => t.label.startsWith('Potential'))!.value).toBe('None');
  });

  it('never says None for a gap that could not be priced', () => {
    const tile = (r: ScanResult, label: string) => summaryTiles(r).find((t) => t.label.startsWith(label))!;
    const alone = result([finding({ amountMinor: null })]);
    expect(tile(alone, 'Confirmed')).toMatchObject({ value: '1 not priced' });
    expect(tile(alone, 'Potential').value).toBe('None');
    const both = result([finding({}), finding({ amountMinor: null }), finding({ confidence: 'potential', amountMinor: null })], { usd: { ...none, confirmedUnderMinor: 200 } });
    expect(tile(both, 'Confirmed')).toEqual({ label: 'Confirmed: counted, not billed', value: '2.00 USD', note: '1 more could not be priced' });
    expect(tile(both, 'Potential')).toMatchObject({ value: '1 not priced', note: 'Not added to confirmed' });
  });

  it('says how many metered lines were compared, and how many not', () => {
    expect(summaryTiles(result([]))[0]!.note).toBe('4 metered lines compared');
    expect(summaryTiles({ ...result([]), compared: 1, notCompared: 3 })[0]!.note).toBe('1 metered line compared, 3 not');
  });

  it('counts silent meters as findings to investigate, not money', () => {
    const r = result([finding({ confidence: 'investigate', kind: 'silent', amountMinor: null })]);
    expect(summaryTiles(r).find((t) => t.label === 'Meters to investigate')!.value).toBe('1');
    expect(findingRows(r)[0]!.amount).toBe('Not priced');
    expect(countsByConfidence(r)).toEqual([{ label: 'Confirmed', count: 0 }, { label: 'Potential', count: 0 }, { label: 'To investigate', count: 1 }]);
  });

  it('shows overbilling apart, and only when there is some', () => {
    expect(overbilled(result([], { usd: none }))).toEqual([]);
    expect(overbilled(result([], { usd: { ...none, potentialOverMinor: 990 } })).map((b) => b.title)).toEqual(['Billed more than the meter now counts, potential: 9.90 USD']);
  });

  it('over-billing that could not be priced is not "counted, not billed": it is beside the other over-billing (2026-12-16 review)', () => {
    const r = result([finding({ confidence: 'potential', counted: '80', invoiced: '100', amountMinor: null })]);
    expect(summaryTiles(r).find((t) => t.label.startsWith('Potential'))!.value).toBe('None');
    expect(overbilled(r).map((b) => b.title)).toEqual(['Billed more than the meter now counts: 1 not priced']);
    const both = result([...r.findings, finding({ confidence: 'potential', amountMinor: null }), finding({ confidence: 'investigate', kind: 'silent', counted: '0', amountMinor: null })], { usd: { ...none, potentialOverMinor: 990 } });
    expect(summaryTiles(both).find((t) => t.label.startsWith('Potential'))!.value).toBe('1 not priced');
    expect(overbilled(both).map((b) => b.title)).toEqual(['Billed more than the meter now counts, potential: 9.90 USD', 'Billed more than the meter now counts: 1 not priced']);
  });

  it.each([['80', '100', true], ['100', '80', false], ['100', '100', false], ['9', '10', true], ['10', '9', false], ['1.5', '1.50', false], ['1.05', '1.5', true], ['0', '0.1', true], ['-5', '0', true], ['0', '-5', false], ['-5', '-3', true], ['-3', '-5', false], ['0', '-0', false],
    ['12345678901234567890.1', '12345678901234567890.2', true]])('counted %s, billed %s: billed more is %s', (counted, invoiced, more) => {
    expect(billedMore({ counted, invoiced })).toBe(more);
  });

  it('a proven over-charge and a possible one are two banners, each with its own reason', () => {
    // Volume pricing: 900 billed at 20 cents, 1,000 counted at 15: 30.00 too much. Beside it, 500 billed and 400 now counted at 10 cents.
    const r = result([finding({ counted: '1000', invoiced: '900', amountMinor: -3000 }), finding({ confidence: 'potential', counted: '400', invoiced: '500', amountMinor: -1000 })], { usd: { ...none, confirmedOverMinor: 3000, potentialOverMinor: 1000 } });
    const banners = overbilled(r);
    // Before: one banner, 40.00 USD, put down to cancelled events.
    expect(banners.map((b) => b.title)).toEqual(['Charged more than the counted usage costs, confirmed: 30.00 USD', 'Billed more than the meter now counts, potential: 10.00 USD']);
    expect(banners[0]!.description).toContain('more units cost less');
    expect(banners[0]!.description).not.toContain('cancelled');
    expect(banners[1]!.description).toContain('cancelled after the invoice was finalized');
  });
});

describe('rows', () => {
  it('one row per finding, its id its position, an unpriced gap said so', () => {
    const rows = findingRows(result([finding({}), finding({ amountMinor: null })]));
    expect(rows.map((r) => r.id)).toEqual(['0', '1']);
    expect(rows[0]).toMatchObject({ confidence: 'Confirmed', period: '2026-11-01 to 2026-12-01', counted: '120', billed: '100', amount: '2.00 USD' });
    expect(rows[1]!.amount).toBe('Could not be priced');
  });
});
