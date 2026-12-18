import { describe, expect, it } from 'vitest';
import { buildEvidencePack, csvCell, evidenceSlug, type AssuranceInput, type NormalizedInvoice } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const plan = { name: 'growth', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.20' } } };
const usage = [
  { id: 'e1', customer: 'acme', quantity: '600', timestamp: '2026-01-15T12:00:00Z' },
  { id: 'e2', customer: 'acme', quantity: '700', timestamp: '2026-01-15T13:00:00Z' },
  { id: 'e3', customer: 'acme', quantity: '50', timestamp: '2026-01-20T09:00:00Z', billable: false },
  { id: 'e4', customer: 'bolt', quantity: '900', timestamp: '2026-01-16T12:00:00Z' },
  { id: 'old', customer: 'acme', quantity: '5', timestamp: '2025-12-31T23:59:59Z' },
];
const inv = (customer: string, q: number, amount: number): NormalizedInvoice => ({ id: `in_${customer}`, customer, period, currency: 'usd', status: 'paid', source: 'invoices.json', totalMinor: amount, lines: [{ id: 'il', kind: 'usage', description: 'API requests', quantity: String(q), amountMinor: amount }] });

function report(invoices: NormalizedInvoice[]) {
  const input: AssuranceInput = { period, plan, aggregation: 'sum', usage, usageSource: 'ledger.csv', detectedAt: '2026-02-03T00:00:00Z', invoices, invoicesSource: 'invoices.json', rules: { provider: 'stripe' } };
  return reconcileRevenue(input);
}

describe('evidence packs', () => {
  it('shows one customer\'s usage, invoice and a matching verdict, with only their events in the CSV', () => {
    const invoices = [inv('acme', 1300, 26000), inv('bolt', 900, 18000)];
    const p = buildEvidencePack({ report: report(invoices), customer: 'acme', usage, invoices, generatedAt: '2026-02-03T00:00:00Z', version: '0.1.0' });
    expect(p.markdown).toContain('# Usage and billing evidence: acme');
    expect(p.markdown).toContain('**Billing matches the usage recorded.**');
    expect(p.markdown).toContain('| Usage recorded (billable) | 1,300 units in 2 events |');
    expect(p.markdown).toContain('| Recorded, not billable | 1 event (');
    expect(p.markdown).toContain("| The plan's charge for the usage recorded | 260.00 USD |");
    expect(p.markdown).toContain('| API requests | usage | 1,300 | 260.00 USD |');
    expect(p.markdown).toContain('| 2026-01-15 | 2 | 1,300 |');
    expect(p.markdown).toContain(p.eventsSha256);
    expect(p.eventsCsv).toBe('id,timestamp,quantity,billable\ne1,2026-01-15T12:00:00Z,600,true\ne2,2026-01-15T13:00:00Z,700,true\ne3,2026-01-20T09:00:00Z,50,false\n');
    expect(p.markdown).not.toContain('bolt');
    expect(p.eventsCsv).not.toContain('bolt');
  });

  it('says that the comparison is not complete, never that billing matches, where part of it was not read (2026-12-16 review)', () => {
    const base: AssuranceInput = { period, plan, aggregation: 'sum', usage, usageSource: 'ledger.csv', detectedAt: '2026-02-03T00:00:00Z', providerTotals: { acme: '1300', bolt: '900' }, providerSource: 'Orb', invoices: [inv('bolt', 900, 18000)], invoicesSource: 'Orb' };
    const fee: NormalizedInvoice = { ...inv('acme', 0, 4900), lines: [{ id: 'f', kind: 'base_fee', amountMinor: 4900 }] };
    const pack = (over: Partial<AssuranceInput>, customer = 'acme') => {
      const input = { ...base, ...over };
      const r = reconcileRevenue(input);
      expect(r.discrepancies.filter((d) => d.customer === customer)).toEqual([]);
      return buildEvidencePack({ report: r, customer, usage, ...(input.invoices ? { invoices: input.invoices } : {}), generatedAt: '2026-02-03T00:00:00Z', version: '0.1.0' }).markdown;
    };
    const held = pack({ invoices: [fee, ...base.invoices!], invoicesHeldBack: { acme: 'invoice O-2 is a draft' } });
    expect(held).not.toContain('Billing matches');
    expect(held).toContain('**The comparison is not complete.** No difference was found for acme in this period, but some of what was counted, charged or priced for them could not be read in full');
    expect(pack({ invoices: [fee, ...base.invoices!], invoicesHeldBack: { acme: 'a draft' } }, 'bolt')).toContain('**Billing matches the usage recorded.**');
    // The period's invoices are still to come.
    const early = pack({ detectedAt: '2026-01-20T00:00:00Z' });
    expect(early).toContain('but no invoice read bills this usage yet');
    // Records with nothing to hold them against; the provider's count alone is something.
    expect(pack({ invoices: undefined, providerTotals: undefined })).toContain('but nothing read says what they were billed for all of this usage');
    expect(pack({ invoices: undefined })).toContain('**Billing matches the usage recorded.**');
    // Beside differences it is said as well.
    const short = reconcileRevenue({ ...base, invoices: [inv('acme', 1200, 24000)], priceUnknown: { acme: 'two plans' } });
    expect(buildEvidencePack({ report: short, customer: 'acme', usage, generatedAt: '2026-02-03T00:00:00Z', version: '0.1.0' }).markdown).toMatch(/found\*\* .*The comparison is not complete either: some of what was counted/);
  });

  it('lists the differences when billing does not match', () => {
    const invoices = [inv('acme', 1200, 24000)];
    const p = buildEvidencePack({ report: report(invoices), customer: 'acme', usage, invoices, generatedAt: '2026-02-03T00:00:00Z', version: '0.1.0' });
    expect(p.markdown).toMatch(/\*\*1 difference found\*\*/);
    expect(p.markdown).toContain('## Differences');
    expect(p.markdown).toMatch(/\| confirmed \| .* \| 20\.00 USD not billed \| open \|/);
  });

  it('never names another customer, even in a finding about usage sent under the wrong one', () => {
    const input: AssuranceInput = {
      period, plan, aggregation: 'sum', usage, usageSource: 'ledger.csv', detectedAt: '2026-02-03T00:00:00Z', rules: { provider: 'stripe' },
      submitted: [
        { id: 'e1', customer: 'acme', quantity: '600', timestamp: '2026-01-15T12:00:00Z', receivedAt: '2026-01-15T12:00:01Z', status: 'counted', message: 'counted' },
        { id: 'e2', customer: 'bolt', quantity: '700', timestamp: '2026-01-15T13:00:00Z', receivedAt: '2026-01-15T13:00:01Z', status: 'counted', message: 'counted' },
        { id: 'e4', customer: 'bolt', quantity: '900', timestamp: '2026-01-16T12:00:00Z', receivedAt: '2026-01-16T12:00:01Z', status: 'counted', message: 'counted' },
      ],
      submittedSource: 'send.jsonl',
    };
    const r = reconcileRevenue(input);
    expect(r.discrepancies.some((d) => d.customer === 'acme' && d.title.includes('bolt'))).toBe(true);
    const p = buildEvidencePack({ report: r, customer: 'acme', usage, generatedAt: '2026-02-03T00:00:00Z', version: '0.1.0' });
    expect(p.markdown).not.toContain('bolt');
    expect(p.markdown).toContain('another customer');
  });

  it('makes file-safe names', () => {
    expect(evidenceSlug('acct/123 x')).toBe('acct_123_x');
    expect(evidenceSlug('../../etc')).toBe('.._.._etc');
    expect(evidenceSlug('')).toBe('customer');
  });
});

describe('CSV cells are safe to open in a spreadsheet', () => {
  it('neutralizes formulas in the events CSV of an evidence pack, and the pack still names the CSV it holds', async () => {
    const { createHash } = await import('node:crypto');
    const hostile = [
      { id: '=HYPERLINK("https://evil.example","Click")', customer: 'acme', quantity: '600', timestamp: '2026-01-15T12:00:00Z' },
      { id: '@SUM(1+1)', customer: 'acme', quantity: '-3', timestamp: '2026-01-15T13:00:00Z' },
    ];
    const r = reconcileRevenue({ period, plan, aggregation: 'sum', usage: hostile, usageSource: 'ledger.csv', detectedAt: '2026-02-03T00:00:00Z' });
    const p = buildEvidencePack({ report: r, customer: 'acme', usage: hostile, generatedAt: '2026-02-03T00:00:00Z', version: '0.1.0' });
    const lines = p.eventsCsv.trim().split('\n');
    expect(lines[1]).toBe(`"'=HYPERLINK(""https://evil.example"",""Click"")",2026-01-15T12:00:00Z,600,true`);
    expect(lines.some((l) => l.startsWith("'@SUM(1+1),2026-01-15T13:00:00Z,-3,"))).toBe(true);
    expect(createHash('sha256').update(p.eventsCsv).digest('hex')).toBe(p.eventsSha256);
    expect(p.markdown).toContain(p.eventsSha256);
  });

  it('csvCell: formulas get an apostrophe, numbers (negative too) and ordinary text do not', () => {
    expect(['=1+1', '+1', '-x', '@a', '\tx', '\rx'].map(csvCell)).toEqual(["'=1+1", "'+1", "'-x", "'@a", "'\tx", `"'\rx"`]);
    expect(['-5', '-5.25', '12', 'acme', '', null, undefined, 7].map(csvCell)).toEqual(['-5', '-5.25', '12', 'acme', '', '', '', '7']);
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
  });

  // (2026-12-16 review: two totals of 500 and 540 read as 1,040 units recorded, and the first value's count as all of it.)
  it('on a meter that keeps the last value, the usage recorded is the last total, and each day shows its own', () => {
    const totals = [['2026-01-10', '500'], ['2026-01-20', '520'], ['2026-01-20', '540']].map(([d, quantity], i) => ({ id: `t${i}`, customer: 'acme', quantity: quantity!, timestamp: `${d}T1${i}:00:00Z` }));
    const r = reconcileRevenue({ period, plan, aggregation: 'last', usage: totals, detectedAt: '2026-02-03T00:00:00Z', providerTotals: { acme: '540' } });
    const p = buildEvidencePack({ report: r, customer: 'acme', usage: totals, aggregation: 'last', generatedAt: '2026-02-03T00:00:00Z', version: '0' });
    expect(p.markdown).toContain('| Usage recorded (billable) | 540 units in 3 events |');
    expect(p.markdown).toContain('| Day (UTC) | Events | Total so far |\n|---|---|---|\n| 2026-01-10 | 1 | 500 |\n| 2026-01-20 | 2 | 540 |');
  });

  it('what the provider counted is all the values together, where a customer is priced by one', () => {
    const r = report([]);
    const of = (value: string, ledgerUsage: string, billedUsage: string | null) => ({ ...r.customers.find((c) => c.customer === 'acme')!, dimension: { key: 'model', value }, ledgerUsage, billedUsage, billedSource: 'provider' as const });
    const pack = (customers: typeof r.customers) => buildEvidencePack({ report: { ...r, customers }, customer: 'acme', usage, generatedAt: '2026-02-03T00:00:00Z', version: '0' }).markdown;
    expect(pack([of('small', '1000', '990'), of('large', '300', '300')])).toContain('| Counted by the provider | 1,290 units |');
    expect(pack([of('small', '1000', '990'), of('large', '300', null)])).toContain('| Counted by the provider | 990 units (not read for every value) |');
  });

  it('an invoice in another currency is written in its own', () => {
    const jpy: NormalizedInvoice = { ...inv('acme', 1300, 26000), id: 'in_jp', currency: 'jpy', minorUnitDigits: 0 };
    const p = buildEvidencePack({ report: report([]), customer: 'acme', usage, invoices: [jpy], generatedAt: '2026-02-03T00:00:00Z', version: '0' });
    expect(p.markdown).toContain('total 26,000 JPY');
    expect(p.markdown).not.toContain('total 260.00 USD');
  });
});

describe('a ledger whose times are unix seconds (2026-12-16 review)', () => {
  const at = (id: string, quantity: string, iso: string) => ({ id, customer: 'acme', quantity, timestamp: String(Date.parse(iso) / 1000) });
  const rows = [at('b', '3', '2026-01-16T00:00:00Z'), at('a', '2', '2026-01-15T12:00:00Z'), { id: 'c', customer: 'acme', quantity: '5', timestamp: '2026-01-15T23:00:00-05:00' }, at('out', '9', '2026-02-01T00:00:00Z')];
  const pack = (usage: AssuranceInput['usage'], aggregation: 'sum' | 'last' = 'sum') => {
    const r = reconcileRevenue({ period, plan, aggregation, usage, usageSource: 'ledger.csv', detectedAt: '2026-02-03T00:00:00Z', rules: { provider: 'stripe' } });
    return { r, p: buildEvidencePack({ report: r, customer: 'acme', usage, generatedAt: '2026-02-03T00:00:00Z', version: '0', aggregation }) };
  };

  it('holds the rows the run counted, in order and under their day in UTC (before: none of them)', () => {
    const { r, p } = pack(rows);
    expect(r.customers[0]!.ledgerUsage).toBe('10');
    expect(p.markdown).toContain('| Usage recorded (billable) | 10 units in 3 events |');
    expect(p.markdown).toContain('| 2026-01-15 | 1 | 2 |');
    expect(p.markdown).toContain('| 2026-01-16 | 2 | 8 |');
    expect(p.eventsCsv).toBe('id,timestamp,quantity,billable\na,2026-01-15T12:00:00Z,2,true\nb,2026-01-16T00:00:00Z,3,true\nc,2026-01-15T23:00:00-05:00,5,true\n');
  });
  it('a row with no time is counted by the run, so it is in the pack', () => {
    const { r, p } = pack([{ id: 'n', customer: 'acme', quantity: '7' }, ...rows]);
    expect(r.customers[0]!.ledgerUsage).toBe('17');
    expect(p.markdown).toContain('| Usage recorded (billable) | 17 units in 4 events |');
    expect(p.markdown).toContain('| no time recorded | 1 | 7 |');
    expect(p.eventsCsv.trim().split('\n').at(-1)).toBe('n,,7,true');
  });
  it('on a meter that keeps the last value, the day shows the one the run took', () => {
    const tie = [{ id: 'z', customer: 'acme', quantity: '4', timestamp: '2026-01-15T12:00:00Z' }, at('a', '6', '2026-01-15T12:00:00Z')];
    const { r, p } = pack(tie, 'last');
    expect(r.customers[0]!.ledgerUsage).toBe('6');
    expect(p.markdown).toContain('| 2026-01-15 | 2 | 6 |');
  });
});
