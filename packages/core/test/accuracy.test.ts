/**
 * The accuracy benchmark as a gate (see test/accuracy/benchmark.ts for how months and faults are made).
 *
 * Hard rules, always: no finding that matches nothing planted is ever confirmed, and no trap is (so no confirmed
 * over-billing finding is unplanted); months with nothing planted have no findings; found amounts are exact; a
 * month counted in another unit has no confirmed finding, and none that claims money when it has three customers or
 * more. Recall and precision may not fall below the published results in docs/accuracy.json. `npm run accuracy` reruns the benchmark and rewrites docs/accuracy.json and docs/accuracy.md.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DECOYS, EVIDENCE, FAULT_LABEL, FAULTS, PRICING, score, totals, TRACKS, TRAPS, type EvidenceSet, type Pricing, type Score, type Track } from './accuracy/benchmark.js';

const ROOT = join(__dirname, '..', '..', '..');
const JSON_PATH = join(ROOT, 'docs', 'accuracy.json');
const MD_PATH = join(ROOT, 'docs', 'accuracy.md');
const UPDATE = process.env.UPDATE_ACCURACY === '1';
const MONTHS = UPDATE ? 2000 : 400;

interface Row { pricing: Pricing; currency: string; track: Track; evidence: EvidenceSet; months: number; decoys: number; decoysLeftAlone: number; planted: number; found: number; confirmed: number; recall: number; precision: number; amountPlantedMinor: number; amountErrorMinor: number; findings: number; unmatched: number; unmatchedConfirmed: number; cleanMonths: number; cleanFindings: number; traps: number; trapsNotConfirmed: number; overConfirmed: number; overConfirmedUnplanted: number; unit: Score['unit']; plantedHeld: number; byFault: Score['byFault'] }

function runAll(months: number): Row[] {
  const rows: Row[] = [];
  for (const pricing of Object.keys(PRICING) as Pricing[]) for (const track of Object.keys(TRACKS) as Track[]) for (const evidence of Object.keys(EVIDENCE) as EvidenceSet[]) {
    const s = score(months, evidence, 1, track, pricing);
    const t = totals(s);
    rows.push({
      pricing, currency: PRICING[pricing].currency, track, evidence, months, decoys: t.decoys, decoysLeftAlone: t.decoysLeftAlone, planted: t.planted, found: t.found, confirmed: t.confirmed, recall: t.recall, precision: t.precision,
      amountPlantedMinor: t.amountPlanted, amountErrorMinor: t.amountError, findings: s.findings, unmatched: s.unmatched, unmatchedConfirmed: s.unmatchedConfirmed,
      cleanMonths: s.cleanMonths, cleanFindings: s.cleanFindings, traps: t.traps, trapsNotConfirmed: t.trapsNotConfirmed, overConfirmed: s.overConfirmed, overConfirmedUnplanted: s.overConfirmedUnplanted, unit: s.unit, offset: s.offset, plantedHeld: s.plantedHeld, byFault: s.byFault,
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
  const sum = (f: (r: Row) => number) => rows.reduce((a, r) => a + f(r), 0);
  const all = {
    planted: sum((r) => r.planted), found: sum((r) => r.found), findings: sum((r) => r.findings), unmatched: sum((r) => r.unmatched), unmatchedConfirmed: sum((r) => r.unmatchedConfirmed),
    months: sum((r) => r.months), decoys: sum((r) => r.decoys), decoysLeftAlone: sum((r) => r.decoysLeftAlone), traps: sum((r) => r.traps), trapsNotConfirmed: sum((r) => r.trapsNotConfirmed),
    overConfirmed: sum((r) => r.overConfirmed), overConfirmedUnplanted: sum((r) => r.overConfirmedUnplanted),
    offsetMonths: sum((r) => r.offset.months), offsetRight: sum((r) => r.offset.right), offsetNothingOwed: sum((r) => r.offset.nothingOwed),
    unitMonths: sum((r) => r.unit.months), unitHeld: sum((r) => r.unit.held - r.unit.smallHeld - r.unit.lostHeld), unitLost: sum((r) => r.unit.lost), unitLostHeld: sum((r) => r.unit.lostHeld), unitSmall: sum((r) => r.unit.small), unitSmallHeld: sum((r) => r.unit.smallHeld), unitConfirmed: sum((r) => r.unit.confirmed), plantedHeld: sum((r) => r.plantedHeld),
  };
  const n = (x: number) => x.toLocaleString('en-US');
  const sumFault = (f: (typeof FAULTS)[number]) => rows.reduce((a, r) => ({ planted: a.planted + r.byFault[f].planted, found: a.found + r.byFault[f].found, confirmed: a.confirmed + r.byFault[f].confirmed }), { planted: 0, found: 0, confirmed: 0 });
  const OVER = new Set<(typeof FAULTS)[number]>(['retry_new_identifier', 'not_in_ledger', 'credit_not_applied', 'resent_same_identifier', 'billed_non_billable', 'quantity_too_high', 'provider_excess', 'invoice_quantity_high', 'price_too_high', 'second_invoice', 'batch_resent']);
  const faultRows = (keep: (f: (typeof FAULTS)[number]) => boolean) => FAULTS.filter((f) => !DECOYS.includes(f) && !TRAPS.includes(f) && keep(f)).map((f) => {
    const x = sumFault(f);
    return `| ${FAULT_LABEL[f]} | ${x.planted} | ${x.found} | ${x.planted ? pct(x.confirmed / x.planted) : '—'} |`;
  });
  const decoys = DECOYS.map((f) => { const x = sumFault(f); return `| ${FAULT_LABEL[f].replace(/^Decoy: /, '')} | ${x.planted} | ${x.found} |`; });
  const traps = TRAPS.map((f) => { const x = sumFault(f); return `| ${FAULT_LABEL[f].replace(/^Trap: /, '')} | ${x.planted} | ${x.found} |`; });
  const scored = rows.filter((r) => r.track !== 'unit');
  return [
    '# Accuracy benchmark',
    '',
    `Generated ${generatedAt} by \`npm run accuracy\`. CI reruns a smaller version on every change and fails if the results get worse.`,
    '',
    `**Over-billing first: of ${n(all.overConfirmed)} findings that said, as confirmed, that a customer was over-billed, ${n(all.overConfirmedUnplanted)} were not planted.** A confirmed over-billing finding that is wrong means crediting a customer money they owed, so this is the number every statement about over-billing rests on.`,
    '',
    `**Over ${n(all.months)} generated billing months, Kirbege found ${n(all.found)} of ${n(all.planted)} planted faults (${pct(all.planted ? all.found / all.planted : 1)}), ${all.unmatched} of its ${n(all.findings)} findings matched nothing planted (${all.unmatchedConfirmed} of them confirmed), it left ${n(all.decoysLeftAlone)} of ${n(all.decoys)} decoys alone, it confirmed nothing on ${n(all.trapsNotConfirmed)} of ${n(all.traps)} traps, and the amounts it found were off by ${byCurrency(scored, (r) => r.amountErrorMinor)} in total, out of ${byCurrency(scored, (r) => r.amountPlantedMinor)} planted.**`,
    '',
    '## How it works',
    '',
    '- Each month starts consistent: every event in the usage ledger was sent, counted and invoiced at the plan\'s price.',
    '- Then faults are planted, each with its expected answer written down first: the customer, under- or over-billing, the amount, and the causes that name it correctly. The expected amount comes from a separate, plain price calculation, not from Kirbege\'s pricing code.',
    '- A fault counts as found when a finding has the right customer, direction and cause. Precision counts every finding, including ones that match nothing planted.',
    '- Decoys are planted too: things that look like faults and are not (a retry the provider dropped as a duplicate, a retry cancelled at the provider before the invoice, an event that arrived inside the grace period, prepaid credit applied correctly). A decoy counts as left alone when its customer has no finding at all. A month with only decoys counts as clean.',
    '- Traps are the over-billing look-alikes no data can settle: usage a second sender reported that your export does not hold, and usage from the end of the period before that was billed in this one. The provider did count more than your records for the period, so a report may say so, as potential or to investigate. It must never confirm it. A trap counts as handled when nothing on its customer is confirmed.',
    '- Months are generated from fixed seeds, so the numbers are the same on every run and any failure can be replayed.',
    '',
    '## Results',
    '',
    '| Pricing | Faults | Evidence | Months | Found | Precision | Amount error | Confirmed | Findings matching nothing |',
    '|---|---|---|---|---|---|---|---|---|',
    ...scored.map((r) => `| ${r.pricing} | ${r.track} | ${EVIDENCE[r.evidence].label} | ${r.months} | ${r.found}/${r.planted} (${pct(r.recall)}) | ${pct(r.precision)} | ${money(r.amountErrorMinor, r.currency)} of ${money(r.amountPlantedMinor, r.currency)} | ${r.planted ? pct(r.confirmed / r.planted) : '—'} | ${r.unmatched} (${r.unmatchedConfirmed} confirmed) |`),
    '',
    `Pricing: ${(Object.keys(PRICING) as Pricing[]).map((p) => `${p} is ${PRICING[p].label}`).join('; ')}. Faults: ${(Object.keys(TRACKS) as Track[]).filter((t) => t !== 'unit').map((t) => `${t} is "${TRACKS[t]}"`).join('; ')}.`,
    '',
    '## Over-billing',
    '',
    '| Fault | Planted | Found | Confirmed |',
    '|---|---|---|---|',
    ...faultRows((f) => OVER.has(f)),
    '',
    'What decides the class of an over-billing finding:',
    '',
    '- **Confirmed** when the inputs hold proof that does not depend on your export being complete: an event your records mark as not billable was sent and counted; a quantity above the one recorded under the same identifier; a price above the plan; an invoice quantity above both the provider\'s own count and your records; the same identifier counted more often than your records hold it, where the provider\'s count is above your records by at least those units.',
    '- **Potential** when it is true only if your records hold all of the customer\'s billable usage: the provider counted more than your records; an event your records do not have; a retry under a new identifier (two real requests can share a customer, quantity and time); a second invoice for the period (it may have been voided since).',
    '- With provider counts and no send log, every fault between your app and the provider is found at the right amount under one cause, "billed for more usage than your records show", and is potential: nothing shows which event it was. That is why the confirmed share falls without a send log.',
    '',
    '| Trap | Planted | Nothing confirmed |',
    '|---|---|---|',
    ...traps,
    '',
    'A trap is reported, not left alone. Usage from a second sender reads as "billed for more usage than your records show", potential, with or without a send log. Usage billed a period late is "to investigate" with a send log (the event is in your records, dated in the period before). Without one it reads as a count above the records and is potential: the totals alone cannot show that the usage belongs to the period before.',
    '',
    '### Every customer counted in another unit',
    '',
    `${n(all.unitMonths)} months had the provider count every customer at 2, 60 or 1,000 times the records, or at that fraction of them, as a different unit or a multiplier does. In half of them your app sent the other unit itself, so the send log, where it was given, disagreed with the records too. In three of ten an event was lost on the way as well, and what it is worth cannot be told while the units differ. Nothing was confirmed in any of them (${all.unitConfirmed} findings). In the ${n(all.unitMonths - all.unitSmall - all.unitLost)} months with three customers or more and nothing lost, ${n(all.unitHeld)} had no finding that claims money: every difference was reported to investigate, under one cause that says the two sides may not count the same thing. With an event lost as well, ${n(all.unitLostHeld)} of ${n(all.unitLost)} had none, and in the others the differences are potential. In the ${n(all.unitSmall)} months with one or two customers, the totals cannot tell the pattern from each customer being over-counted on its own, and the differences are potential, except in ${n(all.unitSmallHeld)} where the events in the send log show the ratio.`,
    '',
    `The rule: a ratio shared, within 0.1%, by at least three customers who are at least 80% of those compared. In the other ${n(all.months - all.unitMonths)} months of this benchmark, where faults are planted customer by customer, including months in which a batch was sent again for most customers, it held back ${n(all.plantedHeld)} of the ${n(all.planted)} planted faults. The width comes from this benchmark: at 1% it held one month in 2,000 of the batch months, where three customers had each been over-counted by about 56% for separate reasons.`,
    '',
    'One case this rule gets wrong on purpose, and on the safe side: if every event of most customers is sent exactly twice and no send log is given, the totals read as a unit of 2 and the run reports "to investigate", with the size of each difference and no amount claimed. With a send log the repeats are found event by event and confirmed. A default run does not fail on findings to investigate: `--fail-on investigate` does.',
    '',
    '### Two faults that pull opposite ways',
    '',
    `In ${n(all.offsetMonths)} of the "stacked" months the two faults offset each other: usage lost on the way to the provider and an invoice for more than it counted, or the other way round. What the customer owes is then the difference between your records and the invoice, so the right answer is that one difference, not two findings that partly cancel. Kirbege gave it in ${n(all.offsetRight)} of them, with an amount error of ${byCurrency(rows, (r) => r.offset.amountErrorMinor)}, and said beside it that the provider's count differs from both. In ${n(all.offsetNothingOwed)} the two cancelled exactly and nothing is owed. These months are counted here and not under either fault in the tables.`,
    '',
    '## Under-billing and invoices',
    '',
    '| Fault | Planted | Found | Confirmed |',
    '|---|---|---|---|',
    ...faultRows((f) => !OVER.has(f)),
    '',
    '| Decoy | Planted | Left alone |',
    '|---|---|---|',
    ...decoys,
    '',
    'A customer with usage and no invoice is potential because the invoice may not be issued yet. Prepaid credit not applied is potential because credit granted during the period, or limited to some prices, can explain it. Without a send log, a fault between your app and the provider is found, at the right amount, under the generic cause "the provider counted less (or more) than your records", because nothing shows where on the way it happened.',
    '',
    '## What it found in Kirbege',
    '',
    '- With a send log, a shortfall the events did not explain was reported as "investigate". Without a send log, the same shortfall was confirmed. More evidence made the finding weaker. Fixed: a shortfall against the provider\'s count is confirmed either way.',
    '- A customer with usage and no invoice was reported without an amount, so it never counted in revenue at risk. Fixed: it is potential, priced at the plan.',
    '- A retry the send log showed as accepted, and that was cancelled at the provider before the invoice, was reported twice: as a potential duplicate, and as a confirmed shortfall of the same size, because the provider\'s count did not hold the units the duplicate was said to add. Fixed: where the provider\'s count shows no excess, a send read as counted twice is withdrawn with a warning, and no shortfall is made of it.',
    '- A count above the records was reported as "investigate" whatever its size, so a customer billed for twice their usage did not fail a scheduled run. Fixed: it is potential, with its amount.',
    '- The same identifier counted twice stayed potential even when the provider\'s count was above the records by exactly those units. Fixed: the provider\'s count confirms it, as it confirms a shortfall.',
    '',
    'The faults below were not found by this benchmark. A review of the code on 2026-12-15 found them, and the benchmark had no month that could show them. The look-alikes track, and the half of the other-unit months in which your app sends the other unit itself, were added for them; the version before the fixes confirms findings there that nothing planted.',
    '',
    '- A correction already sent (a negative quantity) was added to the over-billing it corrected. Fixed: it is taken off first.',
    '- A quantity the send log shows as wrong stayed confirmed where the provider\'s count held the right total. Fixed: the count decides, and the finding is withdrawn with a warning.',
    '- Usage counted after the invoice was finalized was priced as units on top of the provider\'s count, which already held them, so tiers, packages and volume prices gave the wrong amount. Fixed: it is priced as the last units of that count.',
    '- An invoice for another period (the 15th to the 15th against a calendar month) was compared with the run\'s count and confirmed. Fixed: that difference is to investigate, under its own cause.',
    '- A base fee charged for part of a cycle was confirmed as a wrong fee. Fixed: the share for the days billed is expected, and any other part-cycle amount is to investigate.',
    '- A count at a fraction of the records (tokens recorded, thousands counted), with one or two customers or with an event lost as well, was a confirmed shortfall of nearly everything. Found by a review on 2026-12-16, and the months that show it were added then. Fixed: where several customers are compared and none has totals that agree, or the only one\'s are not within a factor of two, nothing shows that they are in one unit, and the difference is potential.',
    '- Quantities sent in another unit than your records were one confirmed finding per event. Fixed: one ratio across the events is one finding per customer, to investigate.',
    '- Where the provider counted less than your records and the invoice billed more than it counted (or the other way round), both differences were reported, often both confirmed: a charge and a credit for a bill that could be right. The "stacked" months had such pairs, and this benchmark expected both halves, so it scored the wrong answer as right. Fixed in both: the difference between your records and the invoice is reported once.',
    '',
    '## What it does not cover yet',
    '',
    '- Timing beyond the cases above: runs before the period closes, and timestamps right on the period boundary.',
    '- Several meters, dimensions, discounts, and plans that change during the period.',
    '- Real provider data. Provider behaviour is checked separately, against real accounts where possible: see the provider matrix. In these months a send marked "counted" was counted: whether a provider counts a given send is the meter model\'s question, tested elsewhere.',
    '- Messy inputs: exports with missing or malformed rows, and customer mappings with gaps. The command line reads these before the engine sees them, and its own tests cover them, not this benchmark.',
    '- How often over-billing happens. The benchmark plants faults; it measures nothing about real accounts.',
    '',
    'A perfect score here means Kirbege handles these faults in these generated months. It does not mean it is right about every billing setup.',
    '',
  ].join('\n');
}

describe('accuracy benchmark', () => {
  const rows = runAll(MONTHS);

  it('never confirms a finding that matches nothing or a trap, finds nothing in clean months, leaves decoys alone, holds a month counted in another unit, and prices what it finds exactly', () => {
    for (const r of rows) {
      const where = `${r.pricing}/${r.track}/${r.evidence}`;
      expect(r.unmatchedConfirmed, where).toBe(0);
      expect(r.overConfirmedUnplanted, `confirmed over-billing that nothing planted ${where}`).toBe(0);
      expect(r.cleanFindings, where).toBe(0);
      expect(r.amountErrorMinor, where).toBe(0);
      expect(r.decoysLeftAlone, `decoys left alone ${where}`).toBe(r.decoys);
      expect(r.trapsNotConfirmed, `traps not confirmed ${where}`).toBe(r.traps);
      // Two faults that pull opposite ways are the one difference that is owed, every time.
      expect(r.offset.right, `offsetting faults ${where}`).toBe(r.offset.months);
      expect(r.offset.amountErrorMinor, `offsetting faults, amount ${where}`).toBe(0);
      // Counted in another unit: never confirmed, and with three customers or more and nothing lost no finding claims money.
      expect(r.unit.confirmed, `unit months, confirmed ${where}`).toBe(0);
      expect(r.unit.held - r.unit.smallHeld - r.unit.lostHeld, `unit months held ${where}`).toBe(r.unit.months - r.unit.small - r.unit.lost);
    }
  });

  it('finds the same with sources that say nothing of credit, discounts, credit notes or subscriptions, and confirms none of it', () => {
    for (const track of Object.keys(TRACKS) as Track[]) {
      const [told, untold] = [score(100, 'all', 1, track), score(100, 'all', 1, track, 'flat', null)].map((s) => ({ found: totals(s).found, findings: s.findings, confirmed: totals(s).confirmed + s.unmatchedConfirmed + s.overConfirmed }));
      expect([untold!.found, untold!.findings], track).toEqual([told!.found, told!.findings]);
      expect(untold!.confirmed, track).toBe(0);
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
