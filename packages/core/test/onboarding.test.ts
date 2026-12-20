import { describe, expect, it } from 'vitest';
import { checkLedger, customerMapFrom, exposureFromReport, formatAssurance, formatLedgerCheck, parseCustomerMap, parseLedger, resolvePeriod } from '../src/index.js';
import { reconcileRevenue } from './known.js';

describe('resolvePeriod', () => {
  const now = new Date('2026-03-10T15:30:00Z');
  it.each([
    ['last-month', '2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z'],
    ['this-month', '2026-03-01T00:00:00Z', '2026-04-01T00:00:00Z'],
    ['yesterday', '2026-03-09T00:00:00Z', '2026-03-10T00:00:00Z'],
    ['today', '2026-03-10T00:00:00Z', '2026-03-11T00:00:00Z'],
    ['2026-01', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'],
    ['2025-12', '2025-12-01T00:00:00Z', '2026-01-01T00:00:00Z'],
    ['2026-02-28', '2026-02-28T00:00:00Z', '2026-03-01T00:00:00Z'],
    ['2026-01-15..2026-02-15', '2026-01-15T00:00:00Z', '2026-02-15T00:00:00Z'],
    ['2026-01-15T10:23:00Z..2026-02-15T10:23:00Z', '2026-01-15T10:23:00Z', '2026-02-15T10:23:00Z'],
  ])('%s', (spec, start, end) => expect(resolvePeriod(spec, now)).toEqual({ start, end }));

  it('January after a December run crosses the year', () => {
    expect(resolvePeriod('last-month', new Date('2026-01-05T00:00:00Z'))).toEqual({ start: '2025-12-01T00:00:00Z', end: '2026-01-01T00:00:00Z' });
  });

  it('rejects what it cannot read', () => {
    expect(() => resolvePeriod('2026-13')).toThrow(/no such month/);
    expect(() => resolvePeriod('2026-02-30')).toThrow(/no such day/);
    expect(() => resolvePeriod('2026-02-01..2026-01-01')).toThrow(/after the start/);
    expect(() => resolvePeriod('last week')).toThrow(/last-month, this-month/);
  });
});

describe('customer maps', () => {
  it('reads common column names and refuses ambiguous mappings', () => {
    const m = parseCustomerMap('account_id,stripe_customer_id\nacct_1,cus_A\nacct_2,cus_B\n', 'map.csv');
    expect(m.toProvider.get('acct_1')).toBe('cus_A');
    expect(m.toApp.get('cus_B')).toBe('acct_2');
    expect(() => parseCustomerMap('name,email\nx,y', 'm')).toThrow(/needs a header/);
    expect(() => customerMapFrom([['a', 'cus_1'], ['b', 'cus_1']], 'm')).toThrow(/mapped from both a and b/);
    expect(() => customerMapFrom([['a', 'cus_1'], ['a', 'cus_2']], 'm')).toThrow(/mapped to both/);
  });

  it('an unmapped customer is an investigate finding, never a confirmed loss', () => {
    const r = reconcileRevenue({
      period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, aggregation: 'sum', detectedAt: '2026-02-02T00:00:00Z',
      plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } } },
      usage: parseLedger('customer,quantity\nacct_1,10\nacct_2,5', 'l'),
      providerTotals: { acct_1: '10' },
      unmapped: { customers: ['acct_2'], provider: 'Stripe', source: 'map.csv' },
    });
    expect(r.discrepancies.map((d) => [d.customer, d.category, d.confidence, d.impact.amountMinor])).toEqual([['acct_2', 'unmapped_customer', 'investigate', 500]]);
    expect(r.summary.confirmedUnderBilledMinor).toBe(0);
    expect(r.summary.investigateMinor).toBe(500);
    expect(r.discrepancies[0]!.title).toMatch(/acct_2 has 5 units of usage but no Stripe customer in map.csv/);
    // The totals leave that customer out, and say so: a check of the same export counts two customers and 15 units.
    expect(formatAssurance(r)).toContain('1 customer · 1 record · 10 units recorded · 10 billed\n  Not in these totals: 1 customer with no billing customer, and their 1 record (to investigate, below).');
  });

  it('says which of the findings to check first are not in the amount beside them', () => {
    // acct_1 is counted 2 units above its records, and acct_2 has no billing customer: 5.00 to investigate, part of no total.
    const found = reconcileRevenue({
      period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, aggregation: 'sum', detectedAt: '2026-02-02T00:00:00Z',
      plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } } },
      usage: parseLedger('customer,quantity\nacct_1,10\nacct_2,5', 'l'),
      providerTotals: { acct_1: '12' },
      unmapped: { customers: ['acct_2'], provider: 'Stripe', source: 'map.csv' },
    });
    expect(found.discrepancies.map((d) => [d.customer, d.impact.amountMinor])).toEqual([['acct_1', -200], ['acct_2', 500]]);
    // The words are the subject here, not what makes an over-count potential: the first finding is set to it.
    const text = (potential: string[]) => {
      const r = { ...found, discrepancies: found.discrepancies.map((d) => ({ ...d, confidence: potential.includes(d.customer) ? 'potential' as const : 'investigate' as const })) };
      return formatAssurance({ ...r, exposure: exposureFromReport(r, new Date('2026-02-02T00:00:00Z')) });
    };
    // Two findings under one amount: without the words, the second reads as another over-charge.
    expect(text(['acct_1'])).toContain('  Not confirmed: check first  2.00 USD over-billed · 2 findings (1 to investigate, not in the amount)\n');
    // Both potential: each is in the amount, and nothing is added.
    expect(text(['acct_1', 'acct_2'])).toContain('  Not confirmed: check first  5.00 USD not billed, 2.00 USD over-billed · 2 findings\n');
    // Neither: there is no amount for a finding to be left out of.
    expect(text([])).toContain('  Not confirmed: check first  no money · 2 findings\n');
  });

  it('says nothing is left out of the totals when every customer is mapped', () => {
    const r = reconcileRevenue({
      period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, aggregation: 'sum', detectedAt: '2026-02-02T00:00:00Z',
      plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } } },
      usage: parseLedger('customer,quantity\nacct_1,10\nacct_2,5', 'l'),
      providerTotals: { acct_1: '10', acct_2: '5' },
    });
    expect(formatAssurance(r)).not.toContain('Not in these totals');
  });
});

describe('checkLedger', () => {
  const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
  const messages = (r: ReturnType<typeof checkLedger>) => r.problems.map((p) => `${p.level}: ${p.message}`);

  it('finds the mistakes that would break a reconciliation', () => {
    const r = checkLedger([
      'event_id,user_id,units,created_at,billable',
      'e1,u1,5,2026-01-02T00:00:00Z,true',
      'e1,u1,5,2026-01-03T00:00:00Z,true', // a repeated identifier
      'e2,u2,abc,2026-01-04T00:00:00Z,true', // not a number
      'e3,u2,3,2026-01-05 10:00:00,true', // no timezone
      'e4,u3,2,1767225600000,true', // milliseconds
      'e5,u3,2,2026-03-01T00:00:00Z,maybe',
      'e6,u4,7,2026-01-09T00:00:00Z,false',
    ].join('\n'), 'usage.csv', { period, provider: 'stripe', sentIds: ['e1', 'zz'] });
    expect(r.ok).toBe(false);
    expect(r.columns).toMatchObject({ customer: 'user_id', quantity: 'units', timestamp: 'created_at', id: 'event_id', billable: 'billable' });
    const m = messages(r).join('\n');
    expect(m).toContain('error: 1 row has a quantity that is not a plain decimal number');
    expect(m).toContain('error: 1 timestamp has no timezone');
    expect(m).toContain('error: 1 timestamp looks like milliseconds');
    expect(m).toContain('error: 1 row has a billable value that is not true or false');
    expect(m).toContain('warning: 1 identifier is used by more than one row');
    expect(m).toContain('warning: Your customer IDs do not look like Stripe customer IDs');
    expect(r.idMatch).toEqual({ ledgerIds: 5, ledgerIdsSent: 1, sentIds: 2, sentIdsInLedger: 1 });
    expect(formatLedgerCheck(r, 'usage.csv')).toContain('✗ Fix the errors before reconciling.');
  });

  it('says when nothing the ledger holds was sent, and when no row is in the period', () => {
    const r = checkLedger('id,customer,quantity,timestamp\nrow-1,cus_A,1,2025-06-01T00:00:00Z', 'l', { period, sentIds: ['evt_1'] });
    const m = messages(r).join('\n');
    expect(m).toContain('error: None of the ledger IDs was sent to the provider');
    expect(m).toContain('warning: No row falls inside');
  });

  it('checks the customer map and the pricing dimension', () => {
    const r = checkLedger('customer,quantity,model\na,1,small\nb,2,huge', 'l', { mappedCustomers: new Set(['a']), dimension: { key: 'model', values: ['small'] } });
    const m = messages(r).join('\n');
    expect(m).toContain('warning: No ID column');
    expect(m).toContain('warning: 1 customer has no provider customer in the map');
    expect(m).toContain('error: 1 values of model have no plan in dimension.plans');
  });

  it('names a true/false column nothing reads when its name says it marks usage that is not billed, or usage that is', () => {
    const rows = 'cus_1,5,2026-01-10T00:00:00Z,e1,false,eu\ncus_1,7,2026-01-11T00:00:00Z,e2,true,eu\ncus_2,3,2026-01-12T00:00:00Z,e3,false,us\n';
    const internal = checkLedger(`customer,quantity,timestamp,id,is_internal,region\n${rows}`, 'usage.csv');
    expect(internal.unreadBillableFlag).toEqual({ column: 'is_internal', mapping: 'billable: not(is_internal)', marked: 1 });
    expect(internal.billableRows).toBe(3);
    expect(internal.problems).toContainEqual({ level: 'warning', message: 'is_internal is not read, so every row counts as billable: it is true on 1 of 3 rows. If it marks usage you do not bill, add under ledgerColumns in the config: billable: not(is_internal). Without it that usage reads as owed, and a customer billed for it is not found.' });
    expect(internal.ok).toBe(true);
    // The other way round: true marks what is billed, so the rows that are not true are the ones it would take out.
    const chargeable = checkLedger(`customer,quantity,timestamp,id,chargeable,region\n${rows}`, 'usage.csv');
    expect(chargeable.unreadBillableFlag).toEqual({ column: 'chargeable', mapping: 'billable: chargeable', marked: 2 });
    expect(chargeable.problems.map((p) => p.message).join('\n')).toContain('it is not true on 2 of 3 rows. If it marks usage you bill, add under ledgerColumns in the config: billable: chargeable.');
    // Read by name or by the mapping, nothing is said; nor for a column of another kind, whatever it is called.
    expect(checkLedger(`customer,quantity,timestamp,id,billable,region\n${rows}`, 'usage.csv')).toMatchObject({ billableRows: 1, columns: { billable: 'billable' } });
    expect(checkLedger(`customer,quantity,timestamp,id,billable,region\n${rows}`, 'usage.csv').unreadBillableFlag).toBeUndefined();
    expect(checkLedger(`customer,quantity,timestamp,id,is_internal,region\n${rows}`, 'usage.csv', { columns: { billable: 'not(is_internal)' } }).unreadBillableFlag).toBeUndefined();
    expect(checkLedger('customer,quantity,timestamp,id,test_suite\ncus_1,5,2026-01-10T00:00:00Z,e1,checkout\n', 'usage.csv').unreadBillableFlag).toBeUndefined();
  });

  it('a clean export is ready', () => {
    const r = checkLedger('id,customer,quantity,timestamp\ne1,cus_A,1,2026-01-02T00:00:00Z', 'l', { period });
    expect(r.ok).toBe(true);
    expect(formatLedgerCheck(r, 'l')).toContain('✓ Ready: events can be matched one by one.');
  });

  it('says how many rows are marked not billable, so that they are not taken for rows outside the period', () => {
    const rows = 'id,customer,quantity,timestamp,is_internal\ne1,cus_A,1,2026-01-02T00:00:00Z,f\ne2,cus_A,2,2026-01-03T00:00:00Z,t\ne3,cus_B,4,2026-01-04T00:00:00Z,t\n';
    const marked = checkLedger(rows, 'usage.csv', { period, columns: { billable: 'not(is_internal)' } });
    expect(marked).toMatchObject({ rows: 3, billableRows: 1, notBillableRows: 2 });
    expect(formatLedgerCheck(marked, 'usage.csv').split('\n')[0]).toBe('usage.csv: 3 rows (CSV), 1 billable (2 marked not billable), 1 customer, 1 units');
    // The counts under it are of the billable rows, and say so: "1 distinct on 1 rows" under "3 rows" read as rows lost.
    expect(formatLedgerCheck(marked, 'usage.csv')).toContain(': 1 billable rows inside, 0 before, 0 after\nIDs: 1 distinct on 1 billable rows');
    // With every row billable there is nothing to say, and the line is as it was.
    const all = checkLedger('id,customer,quantity,timestamp\ne1,cus_A,1,2026-01-02T00:00:00Z\n', 'usage.csv', { period });
    expect(all.notBillableRows).toBeUndefined();
    expect(formatLedgerCheck(all, 'usage.csv').split('\n')[0]).toBe('usage.csv: 1 row (CSV), 1 billable, 1 customer, 1 units');
    expect(formatLedgerCheck(all, 'usage.csv')).toContain(': 1 rows inside, 0 before, 0 after\nIDs: 1 distinct on 1 rows');
  });
});
