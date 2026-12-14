/**
 * What the full-page view shows, worked out from a scan result. Pure, so it is tested without the Dashboard.
 *
 * Wording follows the scan's own rules: confirmed, potential and investigate findings stay apart and are never added
 * together, and a potential amount is never called a loss.
 */
import { stripeMinorDigits, type ScanFinding, type ScanResult } from '@kirbege/stripe';

export type Confidence = ScanFinding['confidence'];

export const CONFIDENCE_LABEL: Record<Confidence, string> = {
  confirmed: 'Confirmed',
  potential: 'Potential',
  investigate: 'To investigate',
};

export const CONFIDENCE_STATUS: Record<string, 'negative' | 'warning' | 'info'> = {
  Confirmed: 'negative',
  Potential: 'warning',
  'To investigate': 'info',
};

/** An amount in minor units as text, exactly (no floating point), for example 123456 USD → "1,234.56 USD". */
export function money(minor: number, currency: string): string {
  const digits = stripeMinorDigits(currency);
  const neg = minor < 0;
  const s = String(Math.abs(Math.trunc(minor))).padStart(digits + 1, '0');
  const whole = s.slice(0, s.length - digits).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = digits ? `.${s.slice(s.length - digits)}` : '';
  return `${neg ? '−' : ''}${whole}${frac} ${currency.toUpperCase()}`;
}

/** A finding's stable id in the URL: its position in the scan, which does not change while the result is shown. */
export const findingId = (index: number) => String(index);

export type FindingRow = {
  id: string;
  confidence: string;
  customer: string;
  invoice: string;
  meter: string;
  period: string;
  counted: string;
  billed: string;
  amount: string;
};

export function findingRows(r: ScanResult): FindingRow[] {
  return r.findings.map((f, i) => ({
    id: findingId(i),
    confidence: CONFIDENCE_LABEL[f.confidence],
    customer: f.customer,
    invoice: f.invoice,
    meter: f.meter,
    period: `${f.period.start.slice(0, 10)} to ${f.period.end.slice(0, 10)}`,
    counted: f.counted,
    billed: f.invoiced,
    amount: f.kind === 'silent' ? 'Not priced' : f.amountMinor === null ? 'Could not be priced' : money(f.amountMinor, f.currency),
  }));
}

export interface Tile { label: string; value: string; note?: string }

/** The overview's top row: one tile per kind of finding, per currency, never summed across kinds. */
export function summaryTiles(r: ScanResult): Tile[] {
  const lines = (n: number) => `${n} metered ${n === 1 ? 'line' : 'lines'}`;
  const tiles: Tile[] = [{ label: 'Invoices checked', value: String(r.invoices), note: r.notCompared ? `${lines(r.compared)} compared, ${r.notCompared} not` : `${lines(r.compared)} compared` }];
  const currencies = Object.keys(r.totals).sort();
  const per = (pick: (t: ScanResult['totals'][string]) => number) =>
    currencies.filter((c) => pick(r.totals[c]!) !== 0).map((c) => money(pick(r.totals[c]!), c)).join(' · ') || 'None';
  tiles.push({ label: 'Confirmed: counted, not billed', value: per((t) => t.confirmedUnderMinor) });
  tiles.push({ label: 'Potential: counted, not billed', value: per((t) => t.potentialUnderMinor), note: 'Not added to confirmed' });
  const silent = r.findings.filter((f) => f.kind === 'silent').length;
  tiles.push({ label: 'Meters to investigate', value: String(silent), note: 'Went silent while still invoiced' });
  return tiles;
}

/** Counts by confidence, for the overview's breakdown list. */
export function countsByConfidence(r: ScanResult): { label: string; count: number }[] {
  return (['confirmed', 'potential', 'investigate'] as const).map((c) => ({ label: CONFIDENCE_LABEL[c], count: r.findings.filter((f) => f.confidence === c).length }));
}

/** Overbilling (billed more than the meter now counts), shown apart: check before crediting. */
export function overbilled(r: ScanResult): string | undefined {
  const parts = Object.keys(r.totals).sort().filter((c) => r.totals[c]!.overMinor !== 0).map((c) => money(r.totals[c]!.overMinor, c));
  return parts.length ? parts.join(' · ') : undefined;
}

export const SCAN_LIMITS =
  'This scan checks one link of the chain: what Stripe counted against what it invoiced. Usage your app never sent, ' +
  'or that Stripe rejected, is invisible to it; only your own records show that. Kirbege reads only and changes nothing in your account.';

export const WINDOWS = [
  { days: 30, label: 'Last 30 days' },
  { days: 90, label: 'Last 90 days' },
  { days: 365, label: 'Last 12 months' },
] as const;
