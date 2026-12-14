// Renders the accuracy benchmark's published results (docs/accuracy.json, written by `npm run accuracy`) into
// /accuracy/ at build time, so the page always shows the numbers CI checks against.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { esc } from './escape.js';

export const ACCURACY_MARKER = '<!-- accuracy-results -->';
export const ACCURACY_SOURCE = fileURLToPath(new URL('../../../docs/accuracy.json', import.meta.url));

interface Row { pricing: string; currency?: string; decoys?: number; decoysLeftAlone?: number; track: string; evidence: string; months: number; planted: number; found: number; confirmed: number; recall: number; precision: number; amountPlantedMinor: number; amountErrorMinor: number; findings: number; unmatched: number; unmatchedConfirmed: number }
interface Published { generatedAt: string; rows: Row[]; byFault: Record<string, { label: string; decoy?: boolean; planted: number; found: number; confirmed: number }> }

const n = (x: number) => x.toLocaleString('en-US');
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const money = (minor: number, currency = 'usd') => {
  const digits = currency === 'jpy' ? 0 : 2;
  return `${(minor / 10 ** digits).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${currency.toUpperCase()}`;
};
const EVIDENCE: Record<string, string> = { all: 'Send log, provider counts, invoices', noSendLog: 'Provider counts and invoices only' };
const TRACK: Record<string, string> = { separate: 'One fault per customer', stacked: 'Two faults on one customer' };
const PRICING: Record<string, string> = { flat: 'Flat price', tiered: 'Included units and tiers', minimum: 'Base fee and minimum charge', jpy: 'Packages, in JPY' };

export function renderAccuracy(): string {
  const p = JSON.parse(readFileSync(ACCURACY_SOURCE, 'utf8')) as Published;
  const sum = (f: (r: Row) => number) => p.rows.reduce((a, r) => a + f(r), 0);
  const months = sum((r) => r.months), planted = sum((r) => r.planted), found = sum((r) => r.found), findings = sum((r) => r.findings);
  const unmatched = sum((r) => r.unmatched), unmatchedConfirmed = sum((r) => r.unmatchedConfirmed);
  const decoys = sum((r) => r.decoys ?? 0), decoysLeftAlone = sum((r) => r.decoysLeftAlone ?? 0);
  // Amounts per currency, never added across currencies.
  const currencies = [...new Set(p.rows.map((r) => r.currency ?? 'usd'))];
  const perCurrency = (f: (r: Row) => number) => currencies.map((c) => money(p.rows.filter((r) => (r.currency ?? 'usd') === c).reduce((a, r) => a + f(r), 0), c)).join(' and ');
  const head = `<dl class="accuracy-figures">
        <div><dt>Planted faults found</dt><dd>${n(found)} of ${n(planted)}</dd></div>
        <div><dt>Findings that matched nothing planted</dt><dd>${n(unmatched)} of ${n(findings)}${unmatched ? ` (${n(unmatchedConfirmed)} confirmed)` : ''}</dd></div>
        ${decoys ? `<div><dt>Decoys left alone</dt><dd>${n(decoysLeftAlone)} of ${n(decoys)}</dd></div>` : ''}
        <div><dt>Amount error</dt><dd>${perCurrency((r) => r.amountErrorMinor)} of ${perCurrency((r) => r.amountPlantedMinor)}</dd></div>
      </dl>
      <p class="muted">${n(months)} generated billing months, results of ${esc(p.generatedAt)}. CI reruns a smaller version on every change and fails if they get worse.</p>`;
  const rows = p.rows.map((r) => `<tr><td>${PRICING[r.pricing] ?? esc(r.pricing)}</td><td>${TRACK[r.track] ?? esc(r.track)}</td><td>${EVIDENCE[r.evidence] ?? esc(r.evidence)}</td><td>${n(r.found)}/${n(r.planted)}</td><td>${pct(r.precision)}</td><td>${money(r.amountErrorMinor, r.currency)}</td><td>${r.planted ? pct(r.confirmed / r.planted) : '—'}</td></tr>`).join('');
  const table = `<div class="table-scroll"><table><thead><tr><th>Pricing</th><th>Faults</th><th>Evidence</th><th>Found</th><th>Precision</th><th>Amount error</th><th>Confirmed</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  const faults = Object.values(p.byFault).filter((f) => !f.decoy).map((f) => `<tr><td>${esc(f.label)}</td><td>${n(f.planted)}</td><td>${n(f.found)}</td><td>${f.planted ? pct(f.confirmed / f.planted) : '—'}</td></tr>`).join('');
  const byFault = `<div class="table-scroll"><table><thead><tr><th>Fault</th><th>Planted</th><th>Found</th><th>Confirmed</th></tr></thead><tbody>${faults}</tbody></table></div>`;
  const decoyRows = Object.values(p.byFault).filter((f) => f.decoy).map((f) => `<tr><td>${esc(f.label.replace(/^Decoy: /, ''))}</td><td>${n(f.planted)}</td><td>${n(f.found)}</td></tr>`).join('');
  const decoyTable = decoyRows ? `\n      <h2 id="decoys">Decoys</h2>\n      <p>Things that look like faults and are not. A decoy is left alone when its customer gets no finding at all.</p>\n      <div class="table-scroll"><table><thead><tr><th>Decoy</th><th>Planted</th><th>Left alone</th></tr></thead><tbody>${decoyRows}</tbody></table></div>` : '';
  return `${head}\n      <h2 id="results">Results</h2>\n      ${table}\n      <h2 id="faults">By fault</h2>\n      ${byFault}${decoyTable}`;
}
