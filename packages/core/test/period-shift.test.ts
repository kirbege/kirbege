/**
 * Usage at the end of a billing period that is billed in the next one: both periods' reports say so, each from its
 * side, instead of one reporting a loss and the other a surplus. And a difference in totals says where it opened.
 */
import { describe, expect, it } from 'vitest';
import { formatAssurance, parseLedger, parseTestFile, resolveMeter, submittedFromRecording, type AssuranceInput, type RecordedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const jan = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const feb = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
const file = parseTestFile({ version: 1, meter: { eventName: 'api_calls', profile: 'stripe' }, plans: { std: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, scenarios: [] });
const plan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const rec = (id: string, customer: string, quantity: string, timestamp: string, receivedAt = timestamp): RecordedEvent => ({ id, customer, eventName: 'api_calls', quantity, timestamp, receivedAt, ref: `send.jsonl:${id}` });
const run = (period: typeof jan, ledger: string[], recorded: RecordedEvent[], over: Partial<AssuranceInput> = {}) => reconcileRevenue({
  period, plan, aggregation: 'sum', usage: parseLedger(ledger.join('\n'), 'ledger.csv'), usageSource: 'ledger.csv', detectedAt: '2026-03-02T00:00:00Z',
  submitted: submittedFromRecording(file, recorded, period, 'send.jsonl'), submittedSource: 'send.jsonl', rules: { ...resolveMeter(file), provider: 'stripe' }, ...over,
} as AssuranceInput);

describe('an event stamped with the end of its hour, at the end of the period', () => {
  // The usage of 23:00 to 24:00 on 31 January is sent stamped 1 February 00:00: Stripe's period excludes its end.
  const ledger = ['id,customer,quantity,timestamp', 'h1,cus_a,100,2026-01-31T22:30:00Z', 'h2,cus_a,60,2026-01-31T23:30:00Z', 'h3,cus_a,70,2026-02-01T00:30:00Z'];
  const sent = [rec('h1', 'cus_a', '100', '2026-01-31T23:00:00Z'), rec('h2', 'cus_a', '60', '2026-02-01T00:00:00Z'), rec('h3', 'cus_a', '70', '2026-02-01T01:00:00Z')];

  it('the closing period says it is billed in the next, and not to bill it by hand', () => {
    const r = run(jan, ledger, sent);
    expect(r.discrepancies.map((d) => [d.cause, d.category, d.confidence, d.impact.amountMinor])).toEqual([['billed_next_period', 'delayed_usage', 'potential', 600]]);
    const d = r.discrepancies[0]!;
    expect(d.title).toBe('Event h2 happened in this period (2026-01-31T23:30:00Z) and was sent dated 2026-02-01T00:00:00Z, in the next: Stripe bills it there, not here');
    expect(d.recovery).toMatchObject({ action: 'investigate' });
    expect(d.recovery!.text).toContain('Do not bill it by hand yet: Stripe bills it on the next period\'s invoice');
    expect(formatAssurance(r)).toContain('1 event was sent dated in the next period, and is billed there');
    expect(formatAssurance(r)).not.toContain('bill by hand, as an invoice item');
  });

  it('the next period names the same event from its side, with nothing to credit', () => {
    const r = run(feb, ledger, sent);
    expect(r.discrepancies.map((d) => [d.cause, d.category, d.confidence])).toEqual([['billed_from_previous_period', 'delayed_usage', 'investigate']]);
    const d = r.discrepancies[0]!;
    expect(d.title).toBe('Event h2 is billed in this period, and your ledger dates it 2026-01-31T23:30:00Z, in the period before: the same usage, billed a period late');
    expect(d.recovery).toMatchObject({ action: 'none' });
    expect(d.recovery!.text).toContain('Nothing to credit');
    expect(r.summary.byConfidence.confirmed).toBe(0);
  });

  it('a provider total below the ledger does not turn the shift into a confirmed loss', () => {
    const r = run(jan, ledger, sent, { providerTotals: { cus_a: '100' }, providerSource: 'stripe' });
    expect(r.discrepancies.map((d) => [d.cause, d.confidence])).toEqual([['billed_next_period', 'potential']]);
  });

  it('an event the ledger does not hold at all is still "not in the ledger"', () => {
    const r = run(feb, ledger, [...sent, rec('zz', 'cus_a', '5', '2026-02-02T00:00:00Z')]);
    expect(r.discrepancies.map((d) => d.cause).sort()).toEqual(['billed_from_previous_period', 'not_in_ledger']);
  });
});

describe('a reporter that sends increases with no identifier and no time of its own', () => {
  // Hourly usage of 10 units; the job runs at five past and sends what is new, dated when it arrives. The last run
  // of January is at 23:05: the 55 minutes after it reach Stripe at 00:05 on 1 February.
  const hours = (from: string, n: number) => Array.from({ length: n }, (_, i) => new Date(Date.parse(from) + i * 3_600_000));
  const ledgerRows = ['customer,quantity,timestamp',
    ...hours('2026-01-30T00:30:00Z', 48).map((t) => `cus_a,10,${t.toISOString()}`),
    ...hours('2026-02-01T00:30:00Z', 24).map((t) => `cus_a,10,${t.toISOString()}`)];
  const sends = [...hours('2026-01-30T01:05:00Z', 72)].map((t, i) => rec(`auto:${i + 1}`, 'cus_a', '10', t.toISOString()));

  it('January: the shortfall is the usage dated after the last send of the period', () => {
    const r = run(jan, ledgerRows, sends);
    expect(r.discrepancies.map((d) => [d.cause, d.category, d.confidence, d.impact.amountMinor])).toEqual([['period_tail', 'delayed_usage', 'investigate', 100]]);
    const d = r.discrepancies[0]!;
    expect(d.title).toBe('10 units in the ledger for cus_a are dated after the last send counted in this period (2026-01-31T23:05:00Z): sent later or not at all, they are not on this period\'s bill');
    expect(d.evidence.map((e) => e.detail)).toEqual(expect.arrayContaining([
      'cus_a: 10 units are dated after the last send counted in this period (2026-01-31T23:05:00Z), the size of the difference',
      'cus_a: the first send after the period ended is dated 2026-02-01T00:05:00Z and carries 10 units, counted in the next period',
      'less was sent than recorded: for events sent with no identifier, that is most often usage never sent, at the end of the period or after a failed run',
    ]));
    expect(d.recovery!.text).toContain('Check the next period\'s report for the same 10 units');
    expect(formatAssurance(r)).toContain('1 customer has usage dated after the last send of the period');
  });

  it('February: the surplus is the same usage, dated before the period', () => {
    const r = run(feb, ledgerRows, sends);
    expect(r.discrepancies.map((d) => [d.cause, d.confidence, d.impact.amountMinor])).toEqual([['period_head', 'investigate', -100]]);
    expect(r.discrepancies[0]!.title).toBe('10 units billed to cus_a in this period match usage your ledger dates before it, after the last send of the period before (2026-01-31T23:05:00Z): billed a period late, not usage your records lack');
    expect(r.discrepancies[0]!.recovery).toMatchObject({ action: 'none' });
  });

  it('a send repeated mid-period: the day and the hour in which the two differ most', () => {
    const twice = [...sends.slice(0, 30), rec('auto:again', 'cus_a', '10', '2026-01-31T06:06:00Z'), ...sends.slice(30)];
    const d = run(jan, ledgerRows, twice).discrepancies;
    // The tail (10 short) and the repeat (10 over) cancel in the total; with the tail sent in time, only the repeat shows.
    expect(d).toEqual([]);
    const tailSent = [...twice, rec('auto:tail', 'cus_a', '10', '2026-01-31T23:59:00Z')].filter((e) => e.id !== 'auto:48');
    const r = run(jan, ledgerRows, [...tailSent, rec('auto:48', 'cus_a', '10', '2026-02-01T00:05:00Z')]);
    expect(r.discrepancies.map((x) => [x.cause, x.confidence, x.impact.amountMinor])).toEqual([['unexplained', 'investigate', -100]]);
    expect(r.discrepancies[0]!.evidence.map((e) => e.detail)).toEqual(expect.arrayContaining([
      'cus_a: the two differ most on 2026-01-31 (UTC): 240 recorded, 260 sent (20 more sent than recorded); in that day, most in the hour from 06:00: 10 recorded, 20 sent (10 more sent than recorded)',
      'more was sent than recorded: for events sent with no identifier, that is most often one send repeated, which the provider counts twice',
    ]));
  });

  it('says nothing about place when a ledger row has no time', () => {
    const r = run(jan, [...ledgerRows, 'cus_a,5,'], sends);
    expect(r.discrepancies.every((x) => x.cause === 'unexplained')).toBe(true);
  });
});

describe('compared in totals only: usage that reached the provider after the invoice was finalized', () => {
  // A daily total for 31 January, sent at 02:30 on 1 February: stamped inside January, an hour and a half after
  // Stripe finalized the invoice (one hour after the period ends by default).
  const ledger = ['customer,quantity,timestamp', 'cus_a,100,2026-01-30T12:00:00Z', 'cus_a,60,2026-01-31T12:00:00Z'];
  const sent = [rec('auto:1', 'cus_a', '100', '2026-01-30T23:59:00Z', '2026-01-31T00:00:00Z'), rec('auto:2', 'cus_a', '60', '2026-01-31T23:59:00Z', '2026-02-01T02:30:00Z')];

  it('is one finding for the customer, potential, and the total is called counted, not billed', () => {
    const r = run(jan, ledger, sent);
    expect(r.discrepancies.map((d) => [d.cause, d.category, d.confidence, d.impact.amountMinor])).toEqual([['late_units_not_invoiced', 'delayed_usage', 'potential', 600]]);
    expect(r.discrepancies[0]!.title).toBe('60 units for cus_a, in 1 send, reached Stripe after this period\'s invoice was finalized: counted, but not billed');
    expect(formatAssurance(r)).toContain('1 customer had usage reach the provider after the period\'s invoice was finalized');
  });

  it('says so beside a difference in the same customer\'s totals', () => {
    const r = run(jan, [...ledger, 'cus_a,5,2026-01-31T13:00:00Z'], sent);
    const d = r.discrepancies.find((x) => x.key === 'total' || x.cause === 'period_tail' || x.cause === 'unexplained')!;
    expect(d.evidence.map((e) => e.detail)).toContain('cus_a: 160 units counted, 60 of them after the invoice was finalized and so on no invoice');
  });

  it('a longer grace period that covers the arrival leaves nothing to report', () => {
    const graced = parseTestFile({ version: 1, meter: { eventName: 'api_calls', profile: 'stripe', lateArrivalGraceSeconds: 3 * 3600 }, plans: { std: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, scenarios: [] });
    const r = run(jan, ledger, sent, { submitted: submittedFromRecording(graced, sent, jan, 'send.jsonl'), rules: { ...resolveMeter(graced), provider: 'stripe' } });
    expect(r.discrepancies).toEqual([]);
  });
});

describe('a price below the smallest unit of the currency for each event', () => {
  // A tenth of a cent an email. 25 emails were never sent: each is worth 0.001, and together 0.03 (rounded).
  const cheap = { name: 'emails', model: { currency: 'eur', usage: { type: 'per_unit' as const, unitPrice: '0.001' } } };
  const ledger = ['id,customer,quantity,timestamp', ...Array.from({ length: 40 }, (_, i) => `e${String(i).padStart(2, '0')},cus_a,1,2026-01-10T12:00:00Z`)];
  const sent = Array.from({ length: 15 }, (_, i) => rec(`e${String(i).padStart(2, '0')}`, 'cus_a', '1', '2026-01-10T12:00:00Z'));
  const r = run(jan, ledger, sent, { plan: cheap });

  it('says each finding is under a cent on its own, not that there is no money', () => {
    const zero = r.discrepancies.filter((d) => d.impact.amountMinor === 0);
    expect(zero.length).toBeGreaterThan(20);
    expect(zero.every((d) => d.impact.belowMinorUnit === true)).toBe(true);
    expect(zero[0]!.impact.method).toContain('On its own this is less than 0.01 EUR, so it shows as nothing');
    expect(zero[0]!.recovery!.text).not.toContain('No money to recover');
    expect(zero[0]!.recovery!.text).toContain('less than 0.01 EUR');
    expect(formatAssurance(r, { perCause: 0 } as never)).toContain('under 0.01 EUR on its own');
    // The amounts still add up to the customer's difference: 40 emails cost 0.04 and the 15 billed 0.02 (0.015, rounded).
    expect(r.discrepancies.reduce((t, d) => t + (d.impact.amountMinor ?? 0), 0)).toBe(2);
  });

  it('units inside an allowance still cost nothing, and say so', () => {
    const allowance = { name: 'std', model: { currency: 'eur', includedUnits: 1000, usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
    const free = run(jan, ledger, sent, { plan: allowance });
    expect(free.discrepancies.every((d) => d.impact.amountMinor === 0 && d.impact.belowMinorUnit === undefined)).toBe(true);
    expect(free.discrepancies[0]!.recovery!.text).toContain('No money to recover');
  });
});

describe('a meter that keeps one value a day, and a period that ends inside a day', () => {
  const daily = parseTestFile({ version: 1, meter: { eventName: 'api_calls', profile: 'stripe', eventTimeWindow: 'day' }, plans: { std: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.10' } } }, scenarios: [] });
  const ledger = ['customer,quantity,timestamp', 'cus_a,100,2026-01-14T09:00:00Z'];
  const sent = [rec('auto:1', 'cus_a', '100', '2026-01-14T23:59:00Z', '2026-01-15T00:00:00Z')];
  const withWindow = (period: typeof jan) => run(period, ledger, sent, { submitted: submittedFromRecording(daily, sent, period, 'send.jsonl'), rules: { ...resolveMeter(daily), provider: 'stripe' } });

  it('says why totals can differ at that boundary', () => {
    const r = withWindow({ start: '2025-12-15T14:30:00Z', end: '2026-01-15T14:30:00Z' });
    expect(r.warnings.join('\n')).toContain('The meter keeps one value for each customer and day (UTC), and this period starts at 2025-12-15T14:30:00Z and ends at 2026-01-15T14:30:00Z, inside a day.');
    expect(r.warnings.join('\n')).toContain('Stripe counts all of it in the period its timestamp falls in');
  });

  it('says nothing when the period is cut at midnight', () => {
    expect(withWindow(jan).warnings.join('\n')).not.toContain('The meter keeps one value');
  });
});
