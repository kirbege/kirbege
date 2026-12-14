/**
 * The accuracy benchmark as a gate (see test/accuracy/benchmark.ts for how months and faults are made).
 *
 * Hard rules, always: no finding that matches nothing planted is ever confirmed; months with nothing planted have no
 * findings; found amounts are exact. Recall and precision may not fall below the published results in
 * docs/accuracy.json. `npm run accuracy` reruns the benchmark and rewrites docs/accuracy.json and docs/accuracy.md.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DECOYS, EVIDENCE, FAULT_LABEL, FAULTS, PRICING, score, totals, TRACKS, type EvidenceSet, type Pricing, type Score, type Track } from './accuracy/benchmark.js';

const ROOT = join(__dirname, '..', '..', '..');
const JSON_PATH = join(ROOT, 'docs', 'accuracy.json');
const MD_PATH = join(ROOT, 'docs', 'accuracy.md');
const UPDATE = process.env.UPDATE_ACCURACY === '1';
const MONTHS = UPDATE ? 2000 : 400;

interface Row { pricing: Pricing; currency: string; track: Track; evidence: EvidenceSet; months: number; decoys: number; decoysLeftAlone: number; planted: number; found: number; confirmed: number; recall: number; precision: number; amountPlantedMinor: number; amountErrorMinor: number; findings: number; unmatched: number; unmatchedConfirmed: number; cleanMonths: number; cleanFindings: number; byFault: Score['byFault'] }

function runAll(months: number): Row[] {
  const rows: Row[] = [];
  for (const pricing of Object.keys(PRICING) as Pricing[]) for (const track of Object.keys(TRACKS) as Track[]) for (const evidence of Object.keys(EVIDENCE) as EvidenceSet[]) {
    const s = score(months, evidence, 1, track, pricing);
    const t = totals(s);
    rows.push({
      pricing, currency: PRICING[pricing].currency, track, evidence, months, decoys: t.decoys, decoysLeftAlone: t.decoysLeftAlone, planted: t.planted, found: t.found, confirmed: t.confirmed, recall: t.recall, precision: t.precision,
      amountPlantedMinor: t.amountPlanted, amountErrorMinor: t.amountError, findings: s.findings, unmatched: s.unmatched, unmatchedConfirmed: s.unmatchedConfirmed,
      cleanMonths: s.cleanMonths, cleanFindings: s.cleanFindings, byFault: s.byFault,
    });
  }
  return rows;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const money = (minor: number, currency: string) => {
  const digits = currency === 'jpy' ? 0 : 2;
  return `${(minor / 10 ** digits).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${currency.toUpperCase()}`;
};
/** Amounts per currency, never added across currencies. */
const byCurrency = (rows: Row[], f: (r: Row) => number) => [...new Set(rows.map((r) => r.currency))].map((c) => money(rows.filter((r) => r.currency === c).reduce((t, r) => t + f(r), 0), c)).join(' and ');

function markdown(rows: Row[], generatedAt: string): string {
  const all = rows.reduce((a, r) => ({ planted: a.planted + r.planted, found: a.found + r.found, findings: a.findings + r.findings, unmatched: a.unmatched + r.unmatched, unmatchedConfirmed: a.unmatchedConfirmed + r.unmatchedConfirmed, months: a.months + r.months, decoys: a.decoys + r.decoys, decoysLeftAlone: a.decoysLeftAlone + r.decoysLeftAlone }), { planted: 0, found: 0, findings: 0, unmatched: 0, unmatchedConfirmed: 0, months: 0, decoys: 0, decoysLeftAlone: 0 });
  const sumFault = (f: (typeof FAULTS)[number]) => rows.reduce((a, r) => ({ planted: a.planted + r.byFault[f].planted, found: a.found + r.byFault[f].found, confirmed: a.confirmed + r.byFault[f].confirmed }), { planted: 0, found: 0, confirmed: 0 });
  const byFault = FAULTS.filter((f) => !DECOYS.includes(f)).map((f) => {
    const x = sumFault(f);
    return `| ${FAULT_LABEL[f]} | ${x.planted} | ${x.found} | ${x.planted ? pct(x.confirmed / x.planted) : '—'} |`;
  });
  const decoys = DECOYS.map((f) => { const x = sumFault(f); return `| ${FAULT_LABEL[f].replace(/^Decoy: /, '')} | ${x.planted} | ${x.found} |`; });
  return [
    '# Accuracy benchmark',
    '',
    `Generated ${generatedAt} by \`npm run accuracy\`. CI reruns a smaller version on every change and fails if the results get worse.`,
    '',
    `**Over ${all.months.toLocaleString('en-US')} generated billing months, Kirbege found ${all.found.toLocaleString('en-US')} of ${all.planted.toLocaleString('en-US')} planted faults (${pct(all.planted ? all.found / all.planted : 1)}), ${all.unmatched} of its ${all.findings.toLocaleString('en-US')} findings matched no planted fault (${all.unmatchedConfirmed} of them confirmed), it left ${all.decoysLeftAlone.toLocaleString('en-US')} of ${all.decoys.toLocaleString('en-US')} decoys alone, and the amounts it found were off by ${byCurrency(rows, (r) => r.amountErrorMinor)} in total, out of ${byCurrency(rows, (r) => r.amountPlantedMinor)} planted.**`,
    '',
    '## How it works',
    '',
    '- Each month starts consistent: every event in the usage ledger was sent, counted and invoiced at the plan\'s price.',
    '- Then faults are planted, each with its expected answer written down first: the customer, under- or over-billing, the amount, and the causes that name it correctly. The expected amount comes from a separate, plain price calculation, not from Kirbege\'s pricing code.',
    '- A fault counts as found when a finding has the right customer, direction and cause. Precision counts every finding, including ones that match nothing planted.',
    '- Decoys are planted too: things that look like faults and are not (a retry the provider dropped as a duplicate, an event that arrived inside the grace period, prepaid credit applied correctly). A decoy counts as left alone when its customer has no finding at all. A month with only decoys counts as clean.',
    '- Months are generated from fixed seeds, so the numbers are the same on every run and any failure can be replayed.',
    '',
    '## Results',
    '',
    '| Pricing | Faults | Evidence | Months | Found | Precision | Amount error | Confirmed | Findings matching nothing |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.pricing} | ${r.track} | ${EVIDENCE[r.evidence].label} | ${r.months} | ${r.found}/${r.planted} (${pct(r.recall)}) | ${pct(r.precision)} | ${money(r.amountErrorMinor, r.currency)} of ${money(r.amountPlantedMinor, r.currency)} | ${r.planted ? pct(r.confirmed / r.planted) : '—'} | ${r.unmatched} (${r.unmatchedConfirmed} confirmed) |`),
    '',
    `Pricing: ${(Object.keys(PRICING) as Pricing[]).map((p) => `${p} is ${PRICING[p].label}`).join('; ')}. Faults: separate is "${TRACKS.separate}"; stacked is "${TRACKS.stacked}".`,
    '',
    '## By fault',
    '',
    '| Fault | Planted | Found | Confirmed |',
    '|---|---|---|---|',
    ...byFault,
    '',
    '| Decoy | Planted | Left alone |',
    '|---|---|---|',
    ...decoys,
    '',
    'Confirmed and potential are by design: a retry with a new identifier, or usage billed that your records do not have, could be real usage your export missed, so Kirbege reports them as potential. A customer with usage and no invoice is potential because the invoice may not be issued yet. Prepaid credit not applied is potential because credit granted during the period, or limited to some prices, can explain it. Without a send log, a fault between your app and the provider is found, at the right amount, under the generic cause "the provider counted less (or more) than your records", because nothing shows where on the way it happened.',
    '',
    '## What it found in Kirbege',
    '',
    '- With a send log, a shortfall the events did not explain was reported as "investigate". Without a send log, the same shortfall was confirmed. More evidence made the finding weaker. Fixed: a shortfall against the provider\'s count is confirmed either way.',
    '- A customer with usage and no invoice was reported without an amount, so it never counted in revenue at risk. Fixed: it is potential, priced at the plan.',
    '',
    '## What it does not cover yet',
    '',
    '- Timing beyond the cases above: events that arrive after the invoice is finalized but are still counted, runs before the period closes, and timestamps right on the period boundary.',
    '- Several meters, dimensions, discounts, and plans that change during the period.',
    '- Real provider data. Provider behaviour is checked separately, against real accounts where possible: see the provider matrix.',
    '- Messy inputs: exports with missing or malformed rows, and customer mappings with gaps. The command line reads these before the engine sees them, and its own tests cover them, not this benchmark.',
    '',
    'A perfect score here means Kirbege handles these faults in these generated months. It does not mean it is right about every billing setup.',
    '',
  ].join('\n');
}

describe('accuracy benchmark', () => {
  const rows = runAll(MONTHS);

  it('never confirms a finding that matches nothing, finds nothing in clean months, leaves decoys alone, and prices what it finds exactly', () => {
    for (const r of rows) {
      const where = `${r.pricing}/${r.track}/${r.evidence}`;
      expect(r.unmatchedConfirmed, where).toBe(0);
      expect(r.cleanFindings, where).toBe(0);
      expect(r.amountErrorMinor, where).toBe(0);
      expect(r.decoysLeftAlone, `decoys left alone ${where}`).toBe(r.decoys);
    }
  });

  it('does no worse than the published results', () => {
    if (UPDATE) {
      const generatedAt = new Date().toISOString().slice(0, 10);
      writeFileSync(JSON_PATH, `${JSON.stringify({ generatedAt, rows: rows.map(({ byFault: _b, ...r }) => r), byFault: Object.fromEntries(FAULTS.map((f) => [f, { label: FAULT_LABEL[f], ...(DECOYS.includes(f) ? { decoy: true } : {}), ...rows.reduce((a, r) => ({ planted: a.planted + r.byFault[f].planted, found: a.found + r.byFault[f].found, confirmed: a.confirmed + r.byFault[f].confirmed }), { planted: 0, found: 0, confirmed: 0 }) }])) }, null, 2)}\n`);
      writeFileSync(MD_PATH, markdown(rows, generatedAt));
      return;
    }
    expect(existsSync(JSON_PATH), 'run npm run accuracy to publish the results first').toBe(true);
    const published = JSON.parse(readFileSync(JSON_PATH, 'utf8')) as { rows: Row[] };
    for (const r of rows) {
      const p = published.rows.find((x) => x.pricing === r.pricing && x.track === r.track && x.evidence === r.evidence);
      expect(p, `${r.pricing}/${r.track}/${r.evidence} is not published`).toBeDefined();
      expect(r.recall, `recall ${r.pricing}/${r.track}/${r.evidence}`).toBeGreaterThanOrEqual(p!.recall);
      expect(r.precision, `precision ${r.pricing}/${r.track}/${r.evidence}`).toBeGreaterThanOrEqual(p!.precision);
    }
  });
}, 300_000);
