import { describe, expect, it } from 'vitest';
import type { ScanFinding, ScanResult } from '@kirbege/stripe';
import { countsByConfidence, findingRows, money, overbilled, summaryTiles } from '../src/scan/present.js';

const finding = (over: Partial<ScanFinding>): ScanFinding => ({
  confidence: 'confirmed', customer: 'cus_1', invoice: 'in_1', invoiceUrl: 'https://dashboard.stripe.com/test/invoices/in_1', meter: 'mtr_1',
  period: { start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z' }, counted: '120', invoiced: '100', amountMinor: 200, currency: 'usd', why: 'late events', ...over,
});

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
    const r = result([finding({}), finding({ confidence: 'potential', amountMinor: 300 })], { usd: { confirmedUnderMinor: 200, potentialUnderMinor: 300, overMinor: 0 } });
    const tiles = summaryTiles(r);
    expect(tiles.find((t) => t.label.startsWith('Confirmed'))!.value).toBe('2.00 USD');
    expect(tiles.find((t) => t.label.startsWith('Potential'))!.value).toBe('3.00 USD');
    expect(tiles.map((t) => t.value)).not.toContain('5.00 USD');
    expect(tiles.find((t) => t.label.startsWith('Potential'))!.note).toBe('Not added to confirmed');
  });

  it('says None when a kind has no amount, and shows each currency on its own', () => {
    const r = result([], { usd: { confirmedUnderMinor: 100, potentialUnderMinor: 0, overMinor: 0 }, eur: { confirmedUnderMinor: 250, potentialUnderMinor: 0, overMinor: 0 } });
    const tiles = summaryTiles(r);
    expect(tiles.find((t) => t.label.startsWith('Confirmed'))!.value).toBe('2.50 EUR · 1.00 USD');
    expect(tiles.find((t) => t.label.startsWith('Potential'))!.value).toBe('None');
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
    expect(overbilled(result([], { usd: { confirmedUnderMinor: 0, potentialUnderMinor: 0, overMinor: 0 } }))).toBeUndefined();
    expect(overbilled(result([], { usd: { confirmedUnderMinor: 0, potentialUnderMinor: 0, overMinor: 990 } }))).toBe('9.90 USD');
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
