/**
 * Nothing is confirmed that the inputs do not prove: an invoice an export holds twice, usage from a time nobody was
 * billed for, units counted after a subscription ended, a fee the plan does not describe, an answer that does not say
 * whether an event was counted. Each case is worked by hand: 0.10 a unit, January, unless it says otherwise.
 */
import { describe, expect, it } from 'vitest';
import { applyPreviousReport, compareMigration, ConfigError, formatMigrationCsv, formatMigrationMarkdown, formatMigrationText, parseInvoices, parseLedger, parseRecording, parseTestFile, submittedFromRecording, type AssuranceInput, type AssuranceReport, type NormalizedInvoice, type NormalizedInvoiceLine } from '../src/index.js';
import { reconcileRevenue, reconcileRevenueByDimension } from './known.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const flat = { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } };
const at = (day: number, time = '12:00:00') => `2026-01-${String(day).padStart(2, '0')}T${time}Z`;
const usage = (quantity: string, over: Partial<NormalizedInvoiceLine> = {}): NormalizedInvoiceLine => ({ id: 'u', kind: 'usage', quantity, amountMinor: Number(quantity) * 10, ...over });
const fee = (amountMinor: number, over: Partial<NormalizedInvoiceLine> = {}): NormalizedInvoiceLine => ({ id: 'f', kind: 'base_fee', amountMinor, ...over });
const invoice = (lines: NormalizedInvoiceLine[], over: Partial<NormalizedInvoice> = {}): NormalizedInvoice => ({ id: 'in_1', customer: 'a', status: 'paid', period, currency: 'usd', totalMinor: lines.reduce((s, l) => s + l.amountMinor, 0), source: 'invoices.jsonl', lines, ...over });
const ledger = (...rows: string[]) => parseLedger(['id,customer,quantity,timestamp', ...rows].join('\n'), 'ledger.csv');
const run = (rows: string[], over: Partial<AssuranceInput> & { model?: object } = {}) => {
  const { model, ...rest } = over;
  return reconcileRevenue({ period, plan: { name: 'p', model: (model ?? flat) as typeof flat }, aggregation: 'sum', usage: ledger(...rows), detectedAt: '2026-02-03T00:00:00Z', ...rest });
};
const found = (r: AssuranceReport) => r.discrepancies.map((d) => [d.confidence, d.cause, d.impact.amountMinor]);
const confirmed = (r: AssuranceReport) => [r.summary.confirmedUnderBilledMinor, r.summary.confirmedOverBilledMinor];

const file = parseTestFile({ version: 1, meter: { eventName: 'api' }, plans: { p: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } } });
type Send = { id: string; units: number; t: string; sentAt?: string; outcome?: string; status?: number };
const sent = (...sends: Send[]) => submittedFromRecording(file, parseRecording(sends.map((s) => JSON.stringify({
  provider: 'stripe', sentAt: s.sentAt ?? s.t, ...(s.outcome ? { outcome: s.outcome } : {}), ...(s.status ? { status: s.status } : {}),
  body: { event_name: 'api', identifier: s.id, timestamp: String(Date.parse(s.t) / 1000), payload: { stripe_customer_id: 'a', value: String(s.units) } },
})).join('\n'), 'sent.jsonl', { keepRefused: true }), period, 'sent.jsonl');

describe('an invoice the input holds more than once', () => {
  const model = { ...flat, baseFee: '20' };
  it('is one invoice: its base fee is charged once', () => {
    const feeOnly = invoice([usage('0'), fee(2000)]);
    const r = run([`e,a,0,${at(5)}`], { model, invoices: [feeOnly, structuredClone(feeOnly)] });
    expect(found(r)).toEqual([]);
    expect(r.warnings[0]).toBe('Invoice in_1 for a is in the input more than once, with the same content each time: read once. Two exports that overlap do this.');
    // The same through a file, where each line is an invoice.
    const text = `${JSON.stringify(feeOnly)}\n${JSON.stringify(feeOnly)}\n`;
    expect(found(run([`e,a,0,${at(5)}`], { model, invoices: parseInvoices(text, 'invoices.jsonl') }))).toEqual([]);
  });
  it('does not hide what it leaves unbilled: 100 used, 50 billed', () => {
    const half = invoice([usage('50'), fee(2000)]);
    for (const invoices of [[half], [half, structuredClone(half)]]) {
      expect(found(run([`e,a,100,${at(5)}`], { model, providerTotals: { a: '100' }, invoices }))).toEqual([['confirmed', 'invoice_quantity', 500]]);
    }
  });
  it('two different invoices under one ID are refused, by name; one ID at two customers is two invoices', () => {
    expect(() => run([`e,a,100,${at(5)}`], { invoices: [invoice([usage('50')]), invoice([usage('100')])] })).toThrow(ConfigError);
    expect(() => run([`e,a,100,${at(5)}`], { invoices: [invoice([usage('50')]), invoice([usage('100')])] })).toThrow('Invoice in_1 for a is given twice (invoices.jsonl) and the two are not the same');
    expect(found(run([`e,a,100,${at(5)}`, `f,b,50,${at(5)}`], { invoices: [invoice([usage('100')]), invoice([usage('50')], { customer: 'b' })] }))).toEqual([]);
  });
  it('is added up once in a migration check as well', () => {
    const one = invoice([fee(1000)]);
    const p = compareMigration([one, structuredClone(one)], [invoice([fee(1000)], { id: 'n' })], { period, from: 'old', to: 'new' });
    expect([p.summary.pass, p.summary.oldTotalMinor, p.inputs.from.invoices]).toEqual([true, 1000, 1]);
    expect(p.warnings[0]).toContain('old: Invoice in_1 for a is in the input more than once');
  });
});

describe('two invoices with the same lines', () => {
  const model = { ...flat, baseFee: '20' };
  it('that repeat the base fee are a duplicate, however little usage they bill', () => {
    for (const units of ['0', '5']) {
      const pair = ['in_1', 'in_2'].map((id) => invoice([usage(units), fee(2000)], { id, subscription: 's' }));
      const r = run([`e,a,${Number(units) * 2},${at(5)}`], { model, invoices: pair });
      expect(found(r)).toContainEqual(['potential', 'duplicate_invoice', -2000 - Number(units) * 10]);
      expect(confirmed(r)).toEqual([0, 0]);
    }
  });
  it('that bill only usage, and no more than was used, are two charges', () => {
    const r = run([`e,a,100,${at(5)}`], { invoices: ['in_1', 'in_2'].map((id) => invoice([usage('50')], { id })) });
    expect(found(r)).toEqual([]);
  });

  // x: 150 used, 200 billed on two invoices. y: 120 used and billed, 50 and 70.
  const plans = { x: { name: 'x', model: flat }, y: { name: 'y', model: flat } };
  const rows = parseLedger(['id,customer,quantity,timestamp,model', `1,a,150,${at(5)},x`, `2,a,120,${at(6)},y`].join('\n'), 'ledger.csv');
  const line = (value: string, units: string) => usage(units, { id: value, dimension: value });
  const byModel = (over: object) => reconcileRevenueByDimension({ period, aggregation: 'sum', detectedAt: '2026-02-03T00:00:00Z', dimension: { key: 'model', plans }, usage: rows, ...over } as Parameters<typeof reconcileRevenueByDimension>[0]);
  it('are compared whole where each value is priced on its own', () => {
    const r = byModel({ providerTotals: { x: { a: '150' }, y: { a: '120' } }, invoices: [invoice([line('x', '100'), line('y', '50')], { id: 'A' }), invoice([line('x', '100'), line('y', '70')], { id: 'B' })] });
    expect(found(r)).toEqual([['confirmed', 'invoice_quantity', -500]]);
    expect(r.discrepancies[0]!.dimension).toEqual({ key: 'model', value: 'x' });
  });
  it('are still a duplicate there when every line is the same, said once for the run', () => {
    const r = byModel({ providerTotals: { x: { a: '150' }, y: { a: '120' } }, invoices: ['A', 'B'].map((id) => invoice([line('x', '150'), line('y', '120')], { id })) });
    expect(found(r)).toEqual([['potential', 'duplicate_invoice', -2700]]);
    expect(r.warnings.filter((w) => w.includes('set aside as a possible duplicate'))).toHaveLength(1);
  });
  it('count as used against a commitment: 80.00 of 100.00, and a true-up of 20.00', () => {
    const halves = ['A', 'B'].map((id) => invoice([line('x', '250'), line('y', '150')], { id }));
    const usage800 = parseLedger(['id,customer,quantity,timestamp,model', `1,a,500,${at(5)},x`, `2,a,300,${at(6)},y`].join('\n'), 'ledger.csv');
    const commitments = { a: [{ id: 'cm', name: 'Minimum', amountMinor: 10000, termEnd: '2026-02-01T00:00:00Z', usedBeforeMinor: 0, trueUpMinor: 2000, source: 'contract' }] };
    const r = byModel({ usage: usage800, providerTotals: { x: { a: '500' }, y: { a: '300' } }, invoices: halves, commitments });
    expect(found(r)).toEqual([]);
    expect(r.warnings.filter((w) => w.includes('as two charges'))).toHaveLength(1);
  });
});

describe('usage dated outside the time the customer was billed for', () => {
  const from10 = { start: '2026-01-10T00:00:00Z', end: period.end };
  const trial = [`e1,a,300,${at(5)}`, `e2,a,700,${at(12)}`];
  const bill = (units: string, span = from10, more: NormalizedInvoiceLine[] = []) => [invoice([usage(units, { period: span }), ...more])];

  it('a trial the provider did not count is to investigate, with a send log or without', () => {
    const r = run(trial, { providerTotals: { a: '700' }, invoices: bill('700') });
    expect(found(r)).toEqual([['investigate', 'other_period_invoice', 3000]]);
    expect(r.discrepancies[0]!.title).toContain('part of the period only (2026-01-10T00:00:00Z to 2026-02-01T00:00:00Z)');
    const logged = run(trial, { providerTotals: { a: '700' }, invoices: bill('700'), submitted: sent({ id: 'e2', units: 700, t: at(12) }) });
    expect(found(logged)).toEqual([['investigate', 'never_sent', 3000]]);
    expect(logged.discrepancies[0]!.evidence.at(-1)!.detail).toContain('dated outside it');
    // On the send log's word, with no count read.
    expect(confirmed(run(trial, { invoices: bill('700'), submitted: sent({ id: 'e2', units: 700, t: at(12) }) }))).toEqual([0, 0]);
  });
  it('usage inside it that was not counted is a loss, confirmed, beside usage outside it', () => {
    const inside = run([`e2,a,700,${at(12)}`, `e3,a,50,${at(20)}`], { providerTotals: { a: '700' }, invoices: bill('700') });
    expect(found(inside)).toEqual([['confirmed', 'provider_shortfall', 500]]);
    const both = run([...trial, `e3,a,50,${at(20)}`], { providerTotals: { a: '700' }, invoices: bill('700'), submitted: sent({ id: 'e2', units: 700, t: at(12) }) });
    expect(found(both)).toEqual(expect.arrayContaining([['investigate', 'never_sent', 3000], ['confirmed', 'never_sent', 500]]));
  });
  it('after a cancellation: 50 used before it and 50 after, and only the first 50 counted and billed', () => {
    const r = run([`e1,a,50,${at(5)}`, `e2,a,50,${at(20)}`], {
      providerTotals: { a: '50' }, providerAfterBillingEnded: { a: { from: '2026-01-15T00:00:00Z', units: '0' } }, invoices: bill('50', { start: period.start, end: '2026-01-15T00:00:00Z' }),
    });
    expect(found(r)).toEqual([['investigate', 'other_period_invoice', 500]]);
  });
  it('a fee for the next cycle says that the subscription went on, and so does an invoice still to come', () => {
    const rows = [`e1,a,70,${at(5)}`, `e2,a,50,${at(20)}`];
    const first = { start: period.start, end: '2026-01-15T00:00:00Z' };
    const renewed = run(rows, { providerTotals: { a: '70' }, invoices: bill('70', first, [fee(900, { period: { start: first.end, end: '2026-02-15T00:00:00Z' } })]) });
    expect(found(renewed)).toContainEqual(['confirmed', 'provider_shortfall', 500]);
    const held = run(rows, { providerTotals: { a: '70' }, invoices: bill('70', first), invoicesHeldBack: { a: 'in_2 is a draft' } });
    expect(found(held)).toContainEqual(['confirmed', 'provider_shortfall', 500]);
  });
});

describe('units counted after billing ended, which no invoice bills', () => {
  const ended = (units: string, from = '2026-01-15T00:00:00Z') => ({ providerAfterBillingEnded: { a: { from, units } } });
  const upTo = (units: string, end = '2026-01-15T00:00:00Z') => [invoice([usage(units, { period: { start: period.start, end } })])];
  it('are no over-billing, though one of them is an event counted twice', () => {
    // 50 used before it ended and 50 after; the second sent again a day later. 150 counted, 100 of them after. 5.00 billed.
    const r = run([`e1,a,50,${at(10)}`, `e2,a,50,${at(20)}`], {
      ...ended('100'), providerTotals: { a: '150' }, invoices: upTo('50'),
      submitted: sent({ id: 'e1', units: 50, t: at(10) }, { id: 'e2', units: 50, t: at(20) }, { id: 'e2', units: 50, t: at(20), sentAt: at(21, '13:00:00') }),
    });
    expect(found(r)).toEqual([['investigate', 'usage_after_billing_ended', 1000]]);
    expect(r.warnings.join('\n')).toContain('the provider counted 150 for a (50 of them after its billing ended, and on no invoice)');
  });
  it('nor without a send log: 100 recorded, 150 counted, 100 billed', () => {
    const r = run([`e1,a,100,${at(10)}`], { ...ended('50', '2026-01-25T00:00:00Z'), providerTotals: { a: '150' }, invoices: upTo('100', '2026-01-25T00:00:00Z') });
    expect(found(r)).toEqual([['investigate', 'usage_after_billing_ended', 500]]);
  });
  it('what the invoice itself bills above the records is still over-billed, once', () => {
    // 100 counted while billing ran, as recorded, and 150 billed: 50 units too many, not 100.
    const r = run([`e1,a,100,${at(10)}`], { ...ended('50', '2026-01-25T00:00:00Z'), providerTotals: { a: '150' }, invoices: upTo('150', '2026-01-25T00:00:00Z') });
    expect(confirmed(r)).toEqual([0, 500]);
    expect(r.summary.potentialOverBilledMinor).toBe(0);
    // 150 counted while it ran, and billed: 50 above the records, as any count above them is.
    const counted = run([`e1,a,100,${at(10)}`], { ...ended('30', '2026-01-25T00:00:00Z'), providerTotals: { a: '180' }, invoices: upTo('150', '2026-01-25T00:00:00Z') });
    expect(found(counted)).toEqual([['potential', 'provider_excess', -500], ['investigate', 'usage_after_billing_ended', 300]]);
  });
});

describe('base fees: the plan names one, and an invoice can hold more', () => {
  const model = { ...flat, baseFee: '49' };
  const bill = (...lines: NormalizedInvoiceLine[]) => run([`e,a,10,${at(5)}`], { model, invoices: [invoice([usage('10'), ...lines])] });
  it('three seats at the plan\'s fee are no difference; how many are owed is not checked, and said', () => {
    const r = bill(fee(14700, { quantity: '3' }));
    expect(found(r)).toEqual([]);
    expect(r.notChecked.join('\n')).toContain('one is billed for several (seats, or units of the fee: a: 3)');
  });
  it('seats at another price, a second fee, a multiple with no quantity, a year at once: to investigate', () => {
    expect(found(bill(fee(17700, { quantity: '3' })))).toEqual([['investigate', 'base_fee', -3000]]);
    expect(found(bill(fee(4900, { quantity: '1' }), fee(20000, { id: 'support', quantity: '1', description: 'Priority support' })))).toEqual([['investigate', 'base_fee', -20000]]);
    expect(found(bill(fee(14700)))).toEqual([['investigate', 'base_fee', -9800]]);
    expect(found(bill(fee(52000, { period: { start: '2026-01-01T00:00:00Z', end: '2027-01-01T00:00:00Z' } })))).toEqual([['investigate', 'base_fee', -47100]]);
  });
  it('one fee at another price is confirmed, and so is the fee charged twice over on one unit', () => {
    expect(found(bill(fee(5900)))).toEqual([['confirmed', 'base_fee', -1000]]);
    expect(found(bill(fee(5900, { quantity: '1' })))).toEqual([['confirmed', 'base_fee', -1000]]);
    expect(found(bill(fee(9800, { quantity: '1' })))).toEqual([['confirmed', 'base_fee', -4900]]);
  });
  it('one fee in two lines that come to it, and a quantity that is not seats, are no difference', () => {
    expect(found(bill(fee(4900, { quantity: '10' })))).toEqual([]);
    expect(found(bill(fee(4900), fee(4900, { id: 'f2' })))).toEqual([]);
  });
});

describe('an answer that does not say whether the event was counted', () => {
  const rows = [`e0,a,10,${at(9)}`, `e1,a,10,${at(10)}`];
  const log = (...rest: Send[]) => sent({ id: 'e0', units: 10, t: at(9) }, ...rest);
  const failed = { id: 'e1', units: 10, t: at(10), outcome: 'failed', status: 503 };
  const refused = { id: 'e1', units: 10, t: at(10), sentAt: at(10, '12:01:00'), outcome: 'rejected', status: 400 };

  it('a 503, alone or before a refusal that may say the identifier is held: potential, and what would settle it', () => {
    for (const submitted of [log(failed), log(failed, refused), log({ ...failed, status: 409, outcome: 'rejected' })]) {
      const r = run(rows, { submitted });
      expect([r.discrepancies[0]!.confidence, r.discrepancies[0]!.impact.amountMinor]).toEqual(['potential', 100]);
      expect(r.discrepancies[0]!.evidence.at(-1)!.detail).toContain('The provider\'s count, or the invoice, settles it');
      expect(r.groups![0]!.advice).toContain('does not say whether the event was counted');
    }
  });
  it('the count settles it: short by the event, it is confirmed; whole, nothing is reported', () => {
    expect(found(run(rows, { submitted: log(failed, refused), providerTotals: { a: '10' } }))).toEqual([['confirmed', 'dropped:rejected:http:503', 100]]);
    const taken = run(rows, { submitted: log(failed, refused), providerTotals: { a: '20' } });
    expect(found(taken)).toEqual([]);
    expect(taken.warnings.join('\n')).toContain('1 event for a got an error for an answer');
  });
  it('so does the invoice, where no count was read', () => {
    expect(found(run(rows, { submitted: log(failed), invoices: [invoice([usage('10')])] }))).toEqual([['confirmed', 'dropped:rejected:http:503', 100]]);
    expect(confirmed(run(rows, { submitted: log(failed), invoices: [invoice([usage('20')])] }))).toEqual([0, 0]);
  });
  it('no answer at all (a send log\'s "unknown", or a failure with no status) is the same: sent, potential, and settled by the count or the invoice', () => {
    for (const outcome of ['unknown', 'failed']) {
      const lost = { id: 'e1', units: 10, t: at(10), outcome };
      const alone = run(rows, { submitted: log(lost) });
      expect(found(alone), outcome).toEqual([['potential', 'dropped:rejected:send:failed', 100]]);
      expect(alone.discrepancies[0]!.title).toBe('Event e1 was sent, and no answer came');
      expect(alone.discrepancies[0]!.evidence.map((e) => e.detail)).toEqual(expect.arrayContaining([
        `a: 10 at ${at(10)} → rejected: sent, and no answer came, as your send log records`, 'the request got no answer, as the send log records',
        expect.stringContaining('The provider\'s count, or the invoice, settles it'),
      ]));
      expect(alone.groups![0]!.title).toBe('1 event got no answer when sent (a)');
      expect(alone.groups![0]!.advice).toContain('does not say whether the event was counted');
      expect(found(run(rows, { submitted: log(lost), providerTotals: { a: '10' } }))).toEqual([['confirmed', 'dropped:rejected:send:failed', 100]]);
      const taken = run(rows, { submitted: log(lost), providerTotals: { a: '20' } });
      expect([found(taken), taken.warnings.join('\n')]).toEqual([[], expect.stringContaining('1 event for a got an error for an answer')]);
      expect(found(run(rows, { submitted: log(lost), invoices: [invoice([usage('10')])] }))).toEqual([['confirmed', 'dropped:rejected:send:failed', 100]]);
      expect(confirmed(run(rows, { submitted: log(lost), invoices: [invoice([usage('20')])] }))).toEqual([0, 0]);
      // Sent again and taken: nothing is lost, and nothing is said.
      expect(found(run(rows, { submitted: log(lost, { id: 'e1', units: 10, t: at(10), sentAt: at(10, '12:01:00') }) }))).toEqual([]);
    }
  });
  it('a refusal is a refusal: a 400 or a 429 on every attempt was not counted', () => {
    expect(found(run(rows, { submitted: log(refused) }))).toEqual([['confirmed', 'dropped:rejected:http:400', 100]]);
    expect(found(run(rows, { submitted: log({ ...refused, status: 429 }) }))).toEqual([['confirmed', 'dropped:rejected:http:429', 100]]);
  });
});

describe('a migration check over customers in several currencies', () => {
  const one = (id: string, customer: string, currency: string, amountMinor: number) => invoice([fee(amountMinor)], { id, customer, currency });
  const p = compareMigration(
    [one('o1', 'us', 'usd', 10000), one('o2', 'jp', 'jpy', 5000), one('o3', 'kw', 'kwd', 12345), one('o4', 'moved', 'usd', 700)],
    [one('n1', 'us', 'usd', 9900), one('n2', 'jp', 'jpy', 4500), one('n3', 'kw', 'kwd', 12000), one('n4', 'moved', 'jpy', 700)], { period, from: 'old', to: 'new' });
  it('shows each in their own currency, with its decimals', () => {
    const text = formatMigrationText(p);
    expect(text).toContain('jp: MISMATCH, 5,000 JPY → 4,500 JPY (-500 JPY, -10.00%)');
    expect(text).toContain('kw: MISMATCH, 12.345 KWD → 12.000 KWD (-0.345 KWD, -2.79%)');
    expect(text).toContain('us: MISMATCH, 100.00 USD → 99.00 USD (-1.00 USD, -1.00%)');
    expect(formatMigrationMarkdown(p, { generatedAt: at(5), version: '0' })).toContain('| moved | currency differs | 7.00 USD | 700 JPY | — |');
    const csv = formatMigrationCsv(p).split('\n');
    expect(csv.find((l) => l.startsWith('jp,'))).toContain(',jpy,5000,4500,-500,-10.00,');
    expect(csv.find((l) => l.startsWith('moved,'))).toContain(',usd/jpy,7,700,,,');
  });
});

describe('a customer the run could not read or price in full', () => {
  const PLAN = { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
  const base = {
    period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, plan: PLAN, aggregation: 'sum' as const, detectedAt: '2026-02-03T00:00:00Z',
    usage: parseLedger('id,customer,quantity,timestamp\ne1,a,100,2026-01-05T00:00:00Z\ne2,b,100,2026-01-06T00:00:00Z\n'),
  };
  const before = reconcileRevenue({ ...base, providerTotals: { a: '40', b: '40' } });

  it('is named in the report, and their earlier findings are not called gone', () => {
    expect(before.partlyChecked).toBeUndefined();
    expect(before.discrepancies.map((d) => d.customer).sort()).toEqual(['a', 'b']);
    // b is fixed. a could not be read: nobody looked.
    const now = reconcileRevenue({ ...base, providerTotals: { b: '100' }, providerUnread: { a: 'the read failed' } });
    expect(now.partlyChecked).toEqual(['a']);
    const id = (c: string) => before.discrepancies.find((d) => d.customer === c)!.id;
    const r = applyPreviousReport(now, before);
    expect(now.discrepancies.some((d) => d.id === id('a'))).toBe(false);
    expect(r.noLongerDetected).toEqual([id('b')]);
    expect(r.warnings.join('\n')).toContain(`1 earlier finding was not looked at again, because this run could not read or price the customer in full: ${id('a')} (a). It is not shown to be fixed.`);
  });

  it('an invoice held back, or usage on a line no plan is matched to, was not checked either', () => {
    // 100 recorded and counted, 80 invoiced: 2.00 confirmed. Then the invoice is voided, and a draft takes its place.
    const counted = { ...base, providerTotals: { a: '100', b: '100' } };
    const bill = (units: string, over: Partial<NormalizedInvoice> = {}) => invoice([usage(units)], over);
    const first = reconcileRevenue({ ...counted, invoices: [bill('80'), bill('100', { id: 'in_2', customer: 'b' })] });
    expect(found(first)).toEqual([['confirmed', 'invoice_quantity', 200]]);
    for (const [why, over] of [
      ['held back', { invoices: [bill('100', { id: 'in_2', customer: 'b' })], invoicesHeldBack: { a: 'invoice in_3 is a draft' } }],
      ['not placed', { invoices: [invoice([{ id: 'x', kind: 'other' as const, amountMinor: 1000, unmatchedUsage: 'unknown' as const }]), bill('100', { id: 'in_2', customer: 'b' })] }],
    ] as const) {
      const now = reconcileRevenue({ ...counted, ...structuredClone(over) as Partial<AssuranceInput> });
      expect([why, found(now).filter(([, cause]) => cause === 'invoice_quantity'), now.partlyChecked]).toEqual([why, [], ['a']]);
      const r = applyPreviousReport(now, first);
      expect([why, r.noLongerDetected]).toEqual([why, []]);
      expect(r.warnings.join('\n')).toContain('1 earlier finding was not looked at again');
    }
    // Issued in full: it is gone.
    const fixed = reconcileRevenue({ ...counted, invoices: [bill('100'), bill('100', { id: 'in_2', customer: 'b' })] });
    expect([fixed.partlyChecked, applyPreviousReport(fixed, first).noLongerDetected]).toEqual([undefined, [first.discrepancies[0]!.id]]);
  });

  it('a price that is not known counts too, and so does one value of a dimension', () => {
    expect(reconcileRevenue({ ...base, providerTotals: { a: '100', b: '100' }, priceUnknown: { b: 'a contract could not be read' } }).partlyChecked).toEqual(['b']);
    const split = reconcileRevenueByDimension({
      ...base, usage: parseLedger('id,customer,quantity,timestamp,model\ne1,a,100,2026-01-05T00:00:00Z,x\ne2,b,100,2026-01-06T00:00:00Z,y\n'),
      dimension: { key: 'model', plans: { x: PLAN, y: PLAN } }, providerTotals: { x: {}, y: { b: '100' } }, // nothing at all for a
    });
    expect(split.partlyChecked).toEqual(['a']);
  });
});
