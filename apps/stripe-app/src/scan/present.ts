/**
 * What the full-page view shows, worked out from a scan result. Pure, so it is tested without the Dashboard.
 *
 * Wording follows the scan's own rules: confirmed, potential and investigate findings stay apart and are never added
 * together, and a potential amount is never called a loss.
 */
import { isGap, scanAmounts, stripeMinorDigits, type ScanFinding, type ScanResult } from '@kirbege/stripe';

/** Whether the invoice bills more units than the meter counted. Both are decimal text, so they are compared digit by digit: no floating point. */
export function billedMore(f: Pick<ScanFinding, 'counted' | 'invoiced'>): boolean {
  const parts = (s: string) => { const m = /^(-?)0*(\d*)(?:\.(\d*?)0*)?$/.exec(s.trim()); return m ? { neg: m[1] === '-' && Boolean(m[2] || m[3]), whole: m[2] ?? '', frac: m[3] ?? '' } : null; };
  const [a, b] = [parts(f.invoiced), parts(f.counted)];
  if (!a || !b) return Number(f.invoiced) > Number(f.counted);
  if (a.neg !== b.neg) return b.neg;
  const size = a.whole.length - b.whole.length || (a.whole < b.whole ? -1 : a.whole > b.whole ? 1 : a.frac < b.frac ? -1 : a.frac > b.frac ? 1 : 0);
  return a.neg ? size < 0 : size > 0;
}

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
    amount: f.kind === 'silent' || f.kind === 'unbilled' ? 'Not priced' : f.amountMinor === null ? 'Could not be priced' : money(f.amountMinor, f.currency),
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
  // Counted and not billed, at a price the scan could not work out: in no amount, so said beside it.
  const unpriced = (confidence: Confidence) => r.findings.filter((f) => f.confidence === confidence && f.amountMinor === null && isGap(f) && !billedMore(f)).length;
  const tile = (label: string, amount: string, notPriced: number, note?: string): Tile => {
    const notes = [notPriced && amount !== 'None' ? `${notPriced} more could not be priced` : '', note ?? ''].filter(Boolean);
    return { label, value: notPriced && amount === 'None' ? `${notPriced} not priced` : amount, ...(notes.length ? { note: notes.join('. ') } : {}) };
  };
  tiles.push(tile('Confirmed: counted, not billed', per((t) => t.confirmedUnderMinor), unpriced('confirmed')));
  tiles.push(tile('Potential: counted, not billed', per((t) => t.potentialUnderMinor), unpriced('potential'), 'Not added to confirmed'));
  const silent = r.findings.filter((f) => f.kind === 'silent').length;
  const unbilled = r.findings.filter((f) => f.kind === 'unbilled').length;
  tiles.push({ label: 'Meters to investigate', value: String(silent + unbilled), note: unbilled ? `${silent} went silent while still invoiced, ${unbilled} counted usage no line bills` : 'Went silent while still invoiced' });
  return tiles;
}

/** Counts by confidence, for the overview's breakdown list. */
export function countsByConfidence(r: ScanResult): { label: string; count: number }[] {
  return (['confirmed', 'potential', 'investigate'] as const).map((c) => ({ label: CONFIDENCE_LABEL[c], count: r.findings.filter((f) => f.confidence === c).length }));
}

/** What customers were charged too much, shown apart, with confirmed and potential each on its own: never one total. */
export function overbilled(r: ScanResult): { title: string; description: string }[] {
  const priced = scanAmounts(r).filter((a) => a.direction === 'over').map((a) => ({
    title: `${a.label}, ${a.confidence}: ${money(a.minor, a.currency)}`,
    description: a.confidence === 'confirmed'
      ? 'At these prices more units cost less, and the meter counted more than was billed. Credit it by hand if your terms call for it.'
      : 'Not added to a confirmed amount. Check before crediting: an event cancelled after the invoice was finalized can explain it.',
  }));
  // Billed for more than was counted, at a price the scan could not work out: in no amount, so it has its own line.
  const unpriced = r.findings.filter((f) => f.amountMinor === null && isGap(f) && billedMore(f)).length;
  return unpriced === 0 ? priced : [...priced, {
    title: `Billed more than the meter now counts: ${unpriced} not priced`,
    description: 'What the difference is worth could not be worked out. Check before crediting: an event cancelled after the invoice was finalized can explain it.',
  }];
}

export const SCAN_LIMITS =
  'This scan checks one link of the chain: what Stripe counted against what it invoiced. Usage your app never sent, ' +
  'or that Stripe rejected, is invisible to it; only your own records show that. Kirbege reads only and changes nothing in your account.';

export const WINDOWS = [
  { days: 30, label: 'Last 30 days' },
  { days: 90, label: 'Last 90 days' },
  { days: 365, label: 'Last 12 months' },
] as const;
