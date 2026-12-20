import { describe, expect, it } from 'vitest';
import type { NormalizedInvoice } from '../src/assurance.js';
import { compareMigration, currencyDigits, formatMigrationCsv, formatMigrationMarkdown, formatMigrationText, parseMigrationMap, toAppCustomers } from '../src/migration.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const inv = (id: string, customer: string, lines: NormalizedInvoice['lines'], extra: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({
  id, customer, period: JAN, currency: 'usd', status: 'paid', lines, totalMinor: lines.reduce((a, l) => a + l.amountMinor, 0), source: 'test', ...extra,
});
const usage = (amountMinor: number, quantity: string) => ({ id: 'u', kind: 'usage' as const, quantity, amountMinor });
const base = (amountMinor: number) => ({ id: 'b', kind: 'base_fee' as const, amountMinor });
const tax = (amountMinor: number) => ({ id: 't', kind: 'tax' as const, amountMinor });
const opts = { period: JAN, from: 'Stripe', to: 'Metronome' };

describe('migration parity', () => {
  it('matches exact invoices, explains each difference by kind and quantity, and fails the gate on any mismatch', () => {
    const oldI = [inv('in_a', 'acme', [base(4900), usage(6000, '1300')]), inv('in_b', 'bolt', [base(4900), usage(36000, '2200')]), inv('in_c', 'cove', [base(4900)])];
    const newI = [inv('m_a', 'acme', [base(4900), usage(6000, '1300')]), inv('m_b', 'bolt', [base(4900), usage(35000, '2150')]), inv('m_c', 'cove', [base(4900)])];
    const p = compareMigration(oldI, newI, opts);
    expect(p.customers.map((c) => [c.customer, c.status])).toEqual([['acme', 'match'], ['bolt', 'mismatch'], ['cove', 'match']]);
    const bolt = p.customers[1]!;
    expect(bolt.diffMinor).toBe(-1000);
    expect(bolt.diffPercent).toBe('-2.44'); // -1000 / 40900 = -2.4449...
    expect(bolt.notes).toEqual(['usage quantity 2,200 → 2,150 (-50): the two providers counted different usage', 'usage charges 360.00 → 350.00 (-10.00)']);
    expect(p.summary).toMatchObject({ customers: 3, match: 2, mismatch: 1, oldTotalMinor: 56700, newTotalMinor: 55700, netDiffMinor: -1000, absDiffMinor: 1000, pass: false });
    expect(p.currency).toBe('usd');
  });

  it('says why a charge differs where the two sides\' own numbers show it', () => {
    const oldI = [inv('o1', 'a', [base(4900), usage(12000, '300')]), inv('o2', 'b', [base(4900), usage(2320, '58')]), inv('o3', 'c', [base(4900), usage(100, '1')])];
    const newI = [inv('n1', 'a', [base(4900), usage(13500, '300')]), inv('n2', 'b', [usage(2320, '58')]), inv('n3', 'c', [base(5900), usage(100, '1')])];
    const notes = compareMigration(oldI, newI, opts).customers.map((c) => c.notes);
    expect(notes).toEqual([
      // The same quantity at another amount is the price or a tier.
      ['usage charges 120.00 → 135.00 (+15.00): the same quantity on both, so the price or a tier differs'],
      // A fee one side does not bill is named with the side.
      ['base fee 49.00 → 0.00 (-49.00): Metronome bills no base fee'],
      // Two fees that differ carry no reason: the numbers say it all.
      ['base fee 49.00 → 59.00 (+10.00)'],
    ]);
    expect(compareMigration(newI, oldI, opts).customers[1]!.notes).toEqual(['base fee 0.00 → 49.00 (+49.00): Stripe bills no base fee']);
  });

  it('applies the tolerance as the larger of a percentage and an absolute amount, and passes when everything is within it', () => {
    const oldI = [inv('o1', 'a', [usage(10000, '100')]), inv('o2', 'b', [usage(100, '1')])];
    const newI = [inv('n1', 'a', [usage(10090, '100')]), inv('n2', 'b', [usage(101, '1')])];
    expect(compareMigration(oldI, newI, opts).summary.pass).toBe(false); // exact by default
    const p = compareMigration(oldI, newI, { ...opts, tolerancePercent: '1', toleranceMinor: 1 });
    expect(p.customers.map((c) => c.status)).toEqual(['within_tolerance', 'within_tolerance']);
    expect(p.summary.pass).toBe(true);
    // 1% of 100 is 1: 2 minor units over is a mismatch even with the percentage.
    expect(compareMigration(oldI, [newI[0]!, inv('n2', 'b', [usage(102, '1')])], { ...opts, tolerancePercent: '1' }).customers[1]!.status).toBe('mismatch');
  });

  it('differences in both directions do not cancel in the gross total', () => {
    const p = compareMigration([inv('o1', 'a', [base(1000)]), inv('o2', 'b', [base(1000)])], [inv('n1', 'a', [base(1500)]), inv('n2', 'b', [base(500)])], opts);
    expect(p.summary.netDiffMinor).toBe(0);
    expect(p.summary.absDiffMinor).toBe(1000);
    expect(p.summary.pass).toBe(false);
  });

  it('reports customers billed by one provider only, in another currency, or by neither, and the gate fails for the first two', () => {
    const p = compareMigration(
      [inv('o1', 'left', [base(100)]), inv('o2', 'eur', [base(100)])],
      [inv('n1', 'joined', [base(100)]), inv('n2', 'eur', [base(100)], { currency: 'eur' })],
      { ...opts, customers: ['left', 'joined', 'eur', 'idle'] },
    );
    expect(Object.fromEntries(p.customers.map((c) => [c.customer, c.status]))).toEqual({ left: 'only_old', joined: 'only_new', eur: 'currency_differs', idle: 'no_invoices' });
    expect(p.summary).toMatchObject({ onlyOld: 1, onlyNew: 1, currencyDiffers: 1, noInvoices: 1, pass: false });
    expect(p.currency).toBeNull();
    expect(p.warnings[0]).toMatch(/several currencies/);
    expect(p.summary.oldTotalMinor).toBe(0);
    // Billed by one side alone, and named by nothing but an ID: the text says how to see who it is.
    const hint = '    no name for it: a name column in the customer map (name) shows who it is here';
    expect(formatMigrationText(p).split('\n').filter((l) => l === hint)).toHaveLength(2);
    expect(formatMigrationText({ ...p, customers: p.customers.map((c) => ({ ...c, name: 'Named' })) })).not.toContain(hint);
  });

  it('leaves tax out by default (noted), and includes it on request', () => {
    const oldI = [inv('o', 'a', [base(1000), tax(200)])], newI = [inv('n', 'a', [base(1000)])];
    const p = compareMigration(oldI, newI, opts);
    expect(p.customers[0]!.status).toBe('match');
    expect(p.customers[0]!.notes).toEqual(['tax 2.00 → 0.00 (-2.00), not compared']);
    expect(compareMigration(oldI, newI, { ...opts, includeTax: true }).customers[0]!.status).toBe('mismatch');
  });

  it('counts only lines whose service period overlaps the compared period, and flags drafts', () => {
    const dec = { start: '2025-12-01T00:00:00Z', end: '2026-01-01T00:00:00Z' };
    const feb = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
    // Billed in advance: the January invoice carries February's base fee and December's arrears usage.
    const oldI = [inv('o', 'a', [{ ...usage(500, '50'), period: dec }, { ...usage(700, '70'), period: JAN }, { ...base(4900), period: feb }])];
    const newI = [inv('n', 'a', [usage(700, '70')], { status: 'DRAFT' }), inv('n0', 'a', [base(999)], { period: dec })];
    const p = compareMigration(oldI, newI, opts);
    expect(p.customers[0]).toMatchObject({ status: 'match', old: { amountMinor: 700, usageQuantity: '70' }, new: { invoices: ['n'], drafts: 1 } });
    expect(p.customers[0]!.notes).toEqual(['draft invoices: 1 on Metronome; their amounts may still change']);
    expect(p.warnings).toContain('1 matching customer has a draft invoice whose amounts may still change: a. Compare again once they are final.');
  });

  it('refuses fractional minor units, a period that ends before it starts, and negative tolerances', () => {
    expect(() => compareMigration([inv('o', 'a', [base(1.5)])], [], opts)).toThrow(/whole number/);
    expect(() => compareMigration([], [], { ...opts, period: { start: JAN.end, end: JAN.start } })).toThrow(/start before/);
    expect(() => compareMigration([], [], { ...opts, tolerancePercent: '-1' })).toThrow(/zero or positive/);
  });

  it('does not pass when nothing was compared', () => {
    const p = compareMigration([], [], opts);
    expect(p.summary.pass).toBe(false);
    expect(p.warnings).toContain('No customer had invoices on both sides, so nothing was compared: the gate does not pass.');
  });

  describe('a side whose usage lines cannot be told apart (no config names what bills usage)', () => {
    const other = (amountMinor: number) => ({ id: 'x', kind: 'other' as const, amountMinor });
    const oldI = [inv('o1', 'acme', [base(1000), usage(1000, '100')]), inv('o2', 'bolt', [base(1000), usage(1000, '100')])];
    const newI = [inv('n1', 'acme', [other(1000), other(1000)]), inv('n2', 'bolt', [other(1000), other(1200)])];

    it('does not say that usage differs: it says what was not compared, and compares the charges as one amount', () => {
      const p = compareMigration(oldI, newI, { ...opts, to: 'Lago', usageLink: { to: 'lago: { billableMetric: <code> }' } });
      expect(p.customers.map((c) => [c.customer, c.status, c.notes])).toEqual([
        ['acme', 'match', expect.any(Array)],
        ['bolt', 'mismatch', ['usage quantity not compared: no line on Lago is read as usage (Stripe bills 100)', 'usage, base fee and other lines together 20.00 → 22.00 (+2.00)']],
      ]);
      expect(formatMigrationText(p)).not.toContain('counted different usage');
      expect(p.warnings).toEqual(['No line on any Lago invoice is read as usage, so quantities are not compared, and usage, base fees and other lines are compared as one amount. If Lago does bill usage there, name it in a plan of the config (lago: { billableMetric: <code> }) and run again to see them apart.']);
      // The other way round, with no link to name; and the amounts still decide the gate.
      const back = compareMigration(newI, oldI, { ...opts, from: 'invoices.json' });
      expect(back.customers[1]!.notes).toEqual(['usage quantity not compared: no line on invoices.json is read as usage (Metronome bills 100)', 'usage, base fee and other lines together 22.00 → 20.00 (-2.00)']);
      expect(back.warnings[0]).toContain('If invoices.json does bill usage there, mark those lines as usage to see them apart.');
      expect([p.summary.pass, back.summary.pass]).toEqual([false, false]);
    });

    it('still names discounts, credits and tax apart', () => {
      const p = compareMigration([inv('o', 'a', [usage(1000, '1'), { id: 'd', kind: 'discount', amountMinor: -100 }])], [inv('n', 'a', [other(1000), tax(50)])], opts);
      expect(p.customers[0]!.notes).toEqual(expect.arrayContaining([expect.stringMatching(/^discounts -1\.00 → 0\.00/)]));
      expect(p.customers[0]!.notes.join()).not.toContain('together'); // 10.00 on both sides
    });

    it('a usage line with no quantity is not a quantity of 0, and the CSV leaves both cells empty', () => {
      const noQty = { id: 'u', kind: 'usage' as const, amountMinor: 900 };
      const p = compareMigration([inv('o', 'a', [usage(1000, '100')])], [inv('n', 'a', [noQty])], { ...opts, to: 'Polar' });
      expect(p.customers[0]!.notes).toEqual(['usage quantity not compared: a usage line on Polar gives no quantity (Stripe bills 100)', 'usage charges 10.00 → 9.00 (-1.00)']);
      expect(p.warnings).toEqual([]);
      const cells = formatMigrationCsv(p).split('\n').map((l) => l.split(','));
      expect(cells[1]!.slice(cells[0]!.indexOf('old_usage_quantity'), cells[0]!.indexOf('new_usage_quantity') + 1)).toEqual(['100', '']);
    });

    it('one customer billed for no usage, beside others that are, is a difference to look at', () => {
      const p = compareMigration(oldI, [newI[0]!, inv('n2', 'bolt', [base(1000), usage(1000, '100')])], opts);
      expect(p.warnings).toEqual([]);
      expect(p.customers[0]!.notes.join()).toContain('usage charges 10.00 → 0.00');
    });
  });

  it('fingerprints inputs independent of order', () => {
    const a = [inv('o1', 'a', [base(1)]), inv('o2', 'b', [base(2)])];
    const p1 = compareMigration(a, a, opts), p2 = compareMigration([...a].reverse(), a, opts);
    expect(p1.inputs.from.sha256).toBe(p2.inputs.from.sha256);
    expect(p1.inputs.from.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('formats the text summary, the finance report (with sign-off) and CSV, in exact money', () => {
    const p = compareMigration([inv('o', 'acme', [usage(6000, '1300')])], [inv('n', 'acme', [usage(5999, '1300')])], { ...opts, names: new Map([['acme', 'Acme, Inc']]) });
    const text = formatMigrationText(p);
    expect(text).toContain('✗ FAIL: 0 match, 0 within tolerance, 1 mismatch');
    expect(text).toContain('✗ acme (Acme, Inc): MISMATCH, 60.00 USD → 59.99 USD (-0.01 USD, -0.02%)');
    const md = formatMigrationMarkdown(p, { generatedAt: '2026-02-03T00:00:00Z', version: '0.1.0' });
    expect(md).toContain('**Result: FAIL.**');
    expect(md).toContain('| acme (Acme, Inc) | MISMATCH | 60.00 USD | 59.99 USD | -0.01 USD |');
    expect(md).toContain('| Prepared by | | |');
    expect(md).toContain(p.inputs.to.sha256);
    const csv = formatMigrationCsv(p).split('\n');
    expect(csv[0]).toMatch(/^customer,name,status/);
    expect(csv[1]).toBe('acme,"Acme, Inc",mismatch,usd,60,59.99,-0.01,-0.02,1300,1300,o,n,"usage charges 60.00 → 59.99 (-0.01): the same quantity on both, so the price or a tier differs"');
    expect(currencyDigits('JPY')).toBe(0);
    expect(currencyDigits('kwd')).toBe(3);
  });
});

describe('migration map', () => {
  it('maps both providers\' IDs to yours, allows a side to be empty, and refuses duplicates', () => {
    const m = parseMigrationMap('customer,from,to,name\nacme,cus_1,3f6b,Acme\nnewco,,9a1c,\nleft,cus_3,,\n', 'map.csv');
    expect(m.customers).toEqual(['acme', 'newco', 'left']);
    expect(m.fromIds).toEqual(['cus_1', 'cus_3']);
    expect(m.toIds).toEqual(['3f6b', '9a1c']);
    expect(m.names?.get('acme')).toBe('Acme');
    expect(toAppCustomers([inv('x', 'cus_1', [])], m.fromToApp)[0]!.customer).toBe('acme');
    expect(toAppCustomers([inv('x', 'cus_9', [])], m.fromToApp)[0]!.customer).toBe('cus_9');
    expect(() => parseMigrationMap('customer,old,new\n', 'm')).toThrow(/customer, from and to/);
    expect(() => parseMigrationMap('customer,from,to\na,cus_1,x\na,cus_2,y\n', 'm')).toThrow(/twice/);
    expect(() => parseMigrationMap('customer,from,to\na,cus_1,x\nb,cus_1,y\n', 'm')).toThrow(/mapped from both/);
  });
});
