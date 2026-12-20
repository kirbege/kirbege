/**
 * One rule over many generated runs: what a report confirms for a customer never goes past what they owe, or are owed,
 * which is the plan's total for their recorded usage less what their invoice comes to. Each finding can look right on
 * its own and break this together with another (a fourth review of the calculations, 2026-12-15, found two that did).
 *
 * The runs mix what real ones do: a count above or below the records, an invoice that follows either or neither, with
 * quantities or without, paid or a draft, with no send log or one that tells another story, and plans with a base fee,
 * a minimum charge, an allowance, tiers or packages. Further runs price usage by model, bill it on two invoices, repeat
 * rows of the export, and send usage after the invoice was closed.
 */
import { describe, expect, it } from 'vitest';
import { again, cases, startAt } from '../../../vitest.generated.js';
import { calculateInvoice, type PricingModel } from '@kirbege/pricing-engine';
import { parseTestFile, submittedFromRecording, type AppUsageRecord, type AssuranceReport, type NormalizedInvoice, type RecordedEvent } from '../src/index.js';
import { rng } from './accuracy/benchmark.js';
import { reconcileRevenue, reconcileRevenueByDimension } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const T = '2026-01-10T00:00:00Z';
const AFTER_WINDOW = '2026-01-11T13:00:00Z';
const PLANS: PricingModel[] = [
  { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } },
  { currency: 'usd', baseFee: '5', minimumCharge: '12', usage: { type: 'per_unit', unitPrice: '0.10' } },
  { currency: 'usd', includedUnits: '50', usage: { type: 'graduated', tiers: [{ upTo: '40', unitPrice: '0.30' }, { upTo: 'inf', unitPrice: '0.10' }] } },
  { currency: 'jpy', usage: { type: 'package', packageSize: '50', packagePrice: '300', round: 'up' } },
];
const totalFor = (model: PricingModel, units: number) => calculateInvoice(model, { usage: String(units) }).totalMinor;

/** The invoice a provider would issue for these units, with the quantity on its first usage line, or on none. */
function invoiceFor(model: PricingModel, units: number, quantities: boolean, status: string): NormalizedInvoice {
  let first = true;
  const lines = calculateInvoice(model, { usage: String(units) }).lines.map((l, i): NormalizedInvoice['lines'][number] => {
    const kind = l.kind === 'base_fee' ? 'base_fee' : l.kind === 'minimum_adjustment' ? 'minimum' : 'usage';
    const quantity = kind === 'usage' && quantities ? { quantity: first ? String(units) : '0' } : {};
    if (kind === 'usage') first = false;
    return { id: `l${i}`, kind, amountMinor: l.amountMinor, ...quantity };
  });
  return { id: 'in_1', customer: 'a', status, period, currency: model.currency, source: 'invoices.json', totalMinor: totalFor(model, units), lines };
}

describe('what is confirmed never goes past what is owed', () => {
  it('over 4,000 generated runs', () => {
    const r = rng(startAt(2026));
    const pick = <X>(xs: X[]): X => xs[Math.floor(r() * xs.length)]!;
    let confirmed = 0;
    for (let n = 0; n < cases(4000); n++) {
      const model = pick(PLANS);
      const recorded = pick([40, 100, 130, 200]);
      const counted = Math.max(0, recorded + pick([-60, -30, 0, 30, 60, 200]));
      const invoiced = Math.max(0, pick([recorded, counted, counted + 25, counted - 25, recorded + 10, recorded - 10]));
      const half = recorded / 2;
      const sent = (id: string, units: number, receivedAt = T): RecordedEvent => ({ id, customer: 'a', eventName: 'api', quantity: String(units), timestamp: T, receivedAt });
      const log = pick<RecordedEvent[] | null>([
        null, [sent('e1', half)], [sent('e1', half), sent('e2', half)], [sent('e1', half), sent('e2', half), sent('e2', half, AFTER_WINDOW)],
        [sent('e1', half), sent('e2', half + 30)], [sent('e1', half), sent('e2', Math.max(1, half - 30))], [sent('e1', half), sent('e2', half), sent('x9', 30)],
      ]);
      const quantities = r() < 0.8;
      const status = pick(['paid', 'paid', 'draft']);
      const read = r() < 0.85;
      const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe', lateArrivalGraceSeconds: 3600 }, plans: { p: model } });
      const { summary } = reconcileRevenue({
        period, plan: { name: 'p', model }, aggregation: 'sum', detectedAt: '2026-02-05T00:00:00Z',
        rules: { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600 },
        usage: ['e1', 'e2'].map((id) => ({ id, customer: 'a', quantity: String(half), timestamp: T })),
        ...(log ? { submitted: submittedFromRecording(file, log, period, 'sent.jsonl') } : {}),
        ...(read ? { providerTotals: { a: String(counted) } } : {}),
        invoices: [invoiceFor(model, invoiced, quantities, status)],
      });
      const owed = totalFor(model, recorded) - totalFor(model, invoiced);
      const where = `case ${n} (${again}), plan ${PLANS.indexOf(model)}: ${recorded} recorded, ${read ? counted : 'no count'} counted, ${invoiced} on a ${status} invoice ${quantities ? 'with' : 'without'} quantities; log ${log?.map((e) => `${e.id}=${e.quantity}`).join(' ') ?? 'none'}`;
      expect(summary.confirmedUnderBilledMinor, where).toBeLessThanOrEqual(Math.max(0, owed));
      expect(summary.confirmedOverBilledMinor, where).toBeLessThanOrEqual(Math.max(0, -owed));
      if (summary.confirmedUnderBilledMinor || summary.confirmedOverBilledMinor) confirmed++;
    }
    // It must not pass by confirming nothing.
    expect(confirmed).toBeGreaterThan(800);
  });

  const FLAT: PricingModel = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } };
  const TIERS: PricingModel = { currency: 'usd', usage: { type: 'graduated', tiers: [{ upTo: '60', unitPrice: '0.30' }, { upTo: 'inf', unitPrice: '0.10' }] } };
  const OTHER: PricingModel = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.30' } };
  const kinds = (r: AssuranceReport) => r.discrepancies.map((d) => `${d.confidence}/${d.cause}/${d.impact.amountMinor}`).join(' ');
  const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);

  it.each([
    ['usage alone', {}],
    ['a base fee and a minimum charge over both', { baseFee: '5', minimumCharge: '20' }],
  ])('over 4,000 runs priced by model: %s', (_, fixed: { baseFee?: string; minimumCharge?: string }) => {
    const r = rng(startAt(2027));
    const pick = <X>(xs: X[]): X => xs[Math.floor(r() * xs.length)]!;
    const fee = fixed.baseFee ? 500 : 0;
    const minimum = fixed.minimumCharge ? 2000 : 0;
    type Units = { x: number; y: number };
    const names = ['x', 'y'] as const;
    let confirmed = 0;
    for (let n = 0; n < cases(4000); n++) {
      const price = { x: pick([FLAT, TIERS]), y: OTHER };
      const recorded: Units = { x: pick([40, 100, 130]), y: pick([0, 50, 100]) };
      const counted: Units = { x: Math.max(0, recorded.x + pick([-30, 0, 0, 30, 60])), y: Math.max(0, recorded.y + pick([-30, 0, 0, 30])) };
      const billed: Units = { x: Math.max(0, pick([recorded.x, counted.x, counted.x + 25, recorded.x - 10])), y: Math.max(0, pick([recorded.y, counted.y, counted.y + 25])) };
      const [named, quantities, read] = [r() < 0.85, r() < 0.85, r() < 0.8];
      // Billed on two invoices, half each: with the plan's tiers run across the two.
      const parts = r() < 0.15 ? 2 : 1;
      const invoices = Array.from({ length: parts }, (_x, i): NormalizedInvoice => ({
        id: `in_${i + 1}`, customer: 'a', status: 'paid', period, currency: 'usd', source: 'invoices.json', totalMinor: 0,
        lines: names.filter((v) => billed[v] > 0).map((v) => ({
          id: v, kind: 'usage', amountMinor: Math.round(totalFor(price[v], billed[v]) / parts),
          ...(quantities ? { quantity: String(billed[v] / parts) } : {}), ...(named ? { dimension: v } : {}),
        })),
      }));
      const usageCharge = sum(invoices.flatMap((i) => i.lines.map((l) => l.amountMinor)));
      if (fee) invoices[0]!.lines.push({ id: 'fee', kind: 'base_fee', amountMinor: fee });
      if (usageCharge + fee < minimum) invoices[0]!.lines.push({ id: 'minimum', kind: 'minimum', amountMinor: minimum - usageCharge - fee });
      for (const i of invoices) i.totalMinor = sum(i.lines.map((l) => l.amountMinor));

      const report = reconcileRevenueByDimension({
        period, aggregation: 'sum', detectedAt: '2026-02-05T00:00:00Z',
        dimension: { key: 'model', plans: { x: { name: 'p', model: { ...price.x, ...fixed } }, y: { name: 'p', model: { ...price.y, ...fixed } } } },
        usage: names.filter((v) => recorded[v] > 0).map((v) => ({ id: `e_${v}`, customer: 'a', quantity: String(recorded[v]), timestamp: T, fields: { model: v } })),
        ...(read ? { providerTotals: { x: { a: String(counted.x) }, y: { a: String(counted.y) } } } : {}),
        invoices,
      });
      const { summary } = report;
      // Each model has its own price, so usage missing under one and too much under the other are two amounts. A minimum
      // charge is due on both together.
      const short = names.map((v) => totalFor(price[v], recorded[v]) - sum(invoices.flatMap((i) => i.lines.filter((l) => l.id === v).map((l) => l.amountMinor))));
      const owed = Math.max(minimum, fee + sum(names.map((v) => totalFor(price[v], recorded[v])))) - sum(invoices.map((i) => i.totalMinor));
      const under = sum(short.map((d) => Math.max(0, d)));
      const over = sum(short.map((d) => Math.max(0, -d)));
      const where = `case ${n} (${again}), ${price.x === TIERS ? 'tiers' : 'flat'}: recorded ${JSON.stringify(recorded)}, counted ${read ? JSON.stringify(counted) : 'not read'}, billed ${JSON.stringify(billed)} on ${parts}, models ${named ? 'named' : 'not named'}, ${quantities ? 'with' : 'without'} quantities → ${kinds(report)}`;
      expect(summary.confirmedUnderBilledMinor, where).toBeLessThanOrEqual(under);
      expect(summary.confirmedOverBilledMinor, where).toBeLessThanOrEqual(over);
      if (over === 0) expect(summary.confirmedUnderBilledMinor, where).toBeLessThanOrEqual(Math.max(0, owed));
      if (under === 0) expect(summary.confirmedOverBilledMinor, where).toBeLessThanOrEqual(Math.max(0, -owed));
      if (summary.confirmedUnderBilledMinor || summary.confirmedOverBilledMinor) confirmed++;
    }
    expect(confirmed).toBeGreaterThan(1200);
  });

  it.each([['one invoice', 1], ['two invoices', 2]])('over 6,000 runs with repeated rows and late usage, on %s', (_, parts) => {
    const r = rng(startAt(2028));
    const pick = <X>(xs: X[]): X => xs[Math.floor(r() * xs.length)]!;
    let confirmed = 0;
    for (let n = 0; n < cases(6000); n++) {
      const model = pick([FLAT, TIERS]);
      const each = pick([20, 50]);
      const rows: AppUsageRecord[] = ['e1', 'e2', 'e3'].map((id) => ({ id, customer: 'a', quantity: String(each), timestamp: T }));
      // The last row twice: an export that repeats it, or two events under one ID. Nothing here says which.
      const usage = r() < 0.4 ? [...rows, r() < 0.3 ? rows[2]! : { ...rows[2]! }] : rows;
      const least = 3 * each;
      const most = usage.length * each;
      const counted = Math.max(0, pick([least, most, least - each, most + each, least + 7]));
      const billed = Math.max(0, pick([least, most, counted, counted + 15, least - each, least - 5, counted + least]));
      const units = parts === 1 ? [billed] : r() < 0.6 ? [billed / 2, billed / 2] : [Math.floor(billed / 3), billed - Math.floor(billed / 3)];
      const [quantities, priced, acrossTiers, late, read] = [r() < 0.85, r() < 0.5, r() < 0.5, r() < 0.4, r() < 0.85];
      let before = 0;
      const invoices = units.map((u, i): NormalizedInvoice => {
        const amountMinor = acrossTiers ? totalFor(model, before + u) - totalFor(model, before) : totalFor(model, u);
        before += u;
        return {
          id: `in_${i + 1}`, customer: 'a', status: 'paid', period, currency: 'usd', source: 'invoices.json', totalMinor: amountMinor,
          lines: [{ id: 'l1', kind: 'usage', amountMinor, ...(quantities ? { quantity: String(u) } : {}), ...(priced ? { priceRef: 'price_1' } : {}) }],
        };
      });
      const file = parseTestFile({ version: 1, meter: { eventName: 'api', profile: 'stripe', lateArrivalGraceSeconds: 3600 }, plans: { p: model } });
      const log = rows.map((e, i): RecordedEvent => ({ id: e.id!, customer: 'a', eventName: 'api', quantity: e.quantity, timestamp: T, receivedAt: i === 2 ? '2026-02-01T05:00:00Z' : T }));
      const report = reconcileRevenue({
        period, plan: { name: 'p', model }, aggregation: 'sum', usage, invoices, detectedAt: '2026-02-05T00:00:00Z',
        ...(late ? { submitted: submittedFromRecording(file, log, period, 'sent.jsonl'), rules: { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600, lateEvents: 'counted_not_billed' as const } } : {}),
        ...(read ? { providerTotals: { a: String(counted) } } : {}),
      });
      const { summary } = report;
      const charged = sum(invoices.map((i) => i.totalMinor));
      // Not billed: against the most that may have been used. Over-billed: against the least. Tiers may run across the
      // invoices or start again on each, so either price of what was billed will do.
      const under = Math.max(0, totalFor(model, most) - charged, totalFor(model, most) - totalFor(model, billed));
      const over = Math.max(0, charged - totalFor(model, least), totalFor(model, billed) - totalFor(model, least));
      const where = `case ${n} (${again}), ${model === TIERS ? 'tiers' : 'flat'}: ${least} to ${most} recorded, ${read ? counted : 'no count'} counted, ${units.join(' + ')} billed for ${charged} ${quantities ? 'with' : 'without'} quantities${late ? ', the last event late' : ''} → ${kinds(report)}`;
      expect(summary.confirmedUnderBilledMinor, where).toBeLessThanOrEqual(under);
      expect(summary.confirmedOverBilledMinor, where).toBeLessThanOrEqual(over);
      if (summary.confirmedUnderBilledMinor || summary.confirmedOverBilledMinor) confirmed++;
    }
    expect(confirmed).toBeGreaterThan(1200);
  });
});

describe('a right invoice, and nothing confirmed', () => {
  const PER_UNIT: PricingModel = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.30' } };
  const plans = { x: { name: 'p', model: PER_UNIT }, y: { name: 'p', model: PER_UNIT } };
  const usageOfX: AppUsageRecord[] = [{ id: 'e1', customer: 'a', quantity: '100', timestamp: T, fields: { model: 'x' } }];
  const line = (id: string, units: number, more: object = {}): NormalizedInvoice['lines'][number] => ({ id, kind: 'usage', quantity: String(units), amountMinor: units * 30, ...more });
  const invoice = (id: string, lines: NormalizedInvoice['lines']): NormalizedInvoice => ({ id, customer: 'a', status: 'paid', period, currency: 'usd', source: 'invoices.json', totalMinor: sum(lines), lines });
  const sum = (lines: NormalizedInvoice['lines']) => lines.reduce((s, l) => s + l.amountMinor, 0);
  const byModel = (counted: { x: string; y: string }, invoices: NormalizedInvoice[]) => reconcileRevenueByDimension({
    period, aggregation: 'sum', detectedAt: '2026-02-05T00:00:00Z', dimension: { key: 'model', plans }, usage: usageOfX,
    providerTotals: { x: { a: counted.x }, y: { a: counted.y } }, invoices,
  });
  const nothingConfirmed = (r: AssuranceReport) => expect([r.summary.confirmedUnderBilledMinor, r.summary.confirmedOverBilledMinor]).toEqual([0, 0]);

  it('usage counted under a model the customer has no records for (before: 9.00 confirmed as not billed)', () => {
    const r = byModel({ x: '100', y: '30' }, [invoice('in_1', [line('l1', 100, { dimension: 'x' })])]);
    nothingConfirmed(r);
    expect(r.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor])).toEqual([['investigate', 'count_disagrees', null]]);
  });

  it('invoice lines that name no model, and a low count (before: 9.00 confirmed as not billed)', () => {
    const r = byModel({ x: '70', y: '0' }, [invoice('in_1', [line('l1', 100)])]);
    nothingConfirmed(r);
    const d = r.discrepancies.find((x) => x.cause === 'provider_shortfall')!;
    expect([d.confidence, d.impact.amountMinor]).toEqual(['potential', 900]);
    expect(d.evidence.map((e) => e.detail).join('\n')).toContain('potential, not confirmed: the invoice also bills usage that names no model or is matched to no plan, on line in_1/l1, and the missing units may be there');
  });

  it('two equal invoices that bill everything between them are two charges (before: 15.00 confirmed as not billed)', () => {
    const halves = [invoice('in_1', [line('l1', 50)]), invoice('in_2', [line('l1', 50)])];
    const usage = [{ id: 'e1', customer: 'a', quantity: '100', timestamp: T }];
    const common = { period, plan: { name: 'p', model: PER_UNIT }, aggregation: 'sum' as const, usage, detectedAt: '2026-02-05T00:00:00Z' };
    const r = reconcileRevenue({ ...common, providerTotals: { a: '100' }, invoices: halves });
    expect(r.discrepancies).toEqual([]);
    expect(r.warnings.join('\n')).toContain('Invoices in_1 and in_2 for a are the same, line for line. Together they bill no more than was used, so both are compared, as two charges.');
    // Where they bill more than was used, the second is still a possible duplicate, and what it covers is not confirmed as missing.
    const twice = reconcileRevenue({ ...common, providerTotals: { a: '100' }, invoices: [invoice('in_1', [line('l1', 80)]), invoice('in_2', [line('l1', 80)])] });
    nothingConfirmed(twice);
    expect(twice.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor])).toEqual(expect.arrayContaining([['potential', 'duplicate_invoice', -2400], ['potential', 'invoice_quantity', 600]]));
  });
});
