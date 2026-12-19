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
    // The tail (10 short) and the repeat (10 over) cancel in the total, and are reported apart: the repeat from the
    // send after which more had been sent than recorded, the tail after the period's last send.
    expect(d.map((x) => [x.cause, x.confidence, x.impact.amountMinor])).toEqual([['period_tail', 'investigate', 100], ['sent_ahead_of_usage', 'investigate', -100]]);
    expect(d[1]!.title).toBe('From 2026-01-31T06:06:00Z, 10 more units had been sent for cus_a than your records hold up to then, to the period\'s last send: most often usage sent twice, which the provider counts twice');
    // Read from the times alone, so the next step is to look at the sender: nothing is credited on it.
    expect(d[1]!.recovery).toMatchObject({ action: 'investigate' });
    expect(d[1]!.recovery!.text).toMatch(/^Look at the sender before crediting anyone: the run just before the send this finding names, and how the sends are dated\. If a send was repeated, cus_a is over-charged by \$?1\.00/);
    expect(d[1]!.recovery!.text).toContain('If the sender dates usage before it happens, or your records miss usage, nothing is owed.');
    expect(formatAssurance(run(jan, ledgerRows, twice))).not.toMatch(/Credit [^\n]*cus_a/);
    const tailSent = [...twice, rec('auto:tail', 'cus_a', '10', '2026-01-31T23:59:00Z')].filter((e) => e.id !== 'auto:48');
    const r = run(jan, ledgerRows, [...tailSent, rec('auto:48', 'cus_a', '10', '2026-02-01T00:05:00Z')]);
    expect(r.discrepancies.map((x) => [x.cause, x.confidence, x.impact.amountMinor])).toEqual([['sent_ahead_of_usage', 'investigate', -100]]);
    expect(r.discrepancies[0]!.evidence.map((e) => e.detail)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^cus_a: by 2026-01-31T06:06:00Z, \d+ units had been sent, dated up to then, and your records hold \d+ up to then; at every later send of the period at least 10 more had been sent than recorded\. Before that, the two agreed at \d+ of \d+ sends$/),
      'read from the send log alone, with no count from the provider: to investigate',
    ]));
  });

  it('February: a send repeated mid-period is found, though the ledger holds January too', () => {
    // Usage up to the last send before the period was sent in January: only what came after it counts as this period's.
    const twice = [...sends.slice(0, 54), rec('auto:again', 'cus_a', '10', '2026-02-01T06:06:00Z'), ...sends.slice(54)];
    const r = run(feb, ledgerRows, twice);
    expect(r.discrepancies.map((x) => [x.cause, x.confidence, x.impact.amountMinor]).sort()).toEqual([['period_head', 'investigate', -100], ['sent_ahead_of_usage', 'investigate', -100]]);
    const ahead = r.discrepancies.find((x) => x.cause === 'sent_ahead_of_usage')!;
    expect(ahead.title).toContain('From 2026-02-01T06:06:00Z, 10 more units had been sent for cus_a than your records hold up to then');
  });

  it('sends that landed after the usage export was taken are not read as sent twice', () => {
    // The export was taken at 22:00 on 31 January and the send log an hour and a half later: the 23:05 send carries usage
    // the export does not hold yet. One send above the records, with none after it, shows nothing that lasts.
    const exportedAt = (iso: string) => ledgerRows.filter((row, i) => i === 0 || row.split(',')[2]! < iso);
    const one = run(jan, exportedAt('2026-01-31T22:00:00Z'), sends.slice(0, 47));
    expect(one.discrepancies.map((x) => [x.cause, x.confidence])).toEqual([['unexplained', 'investigate']]);
    // An export two hours older still: two sends are above the records, the first of them dated after the ledger's last row.
    const two = run(jan, exportedAt('2026-01-31T21:00:00Z'), sends.slice(0, 47));
    expect(two.discrepancies.map((x) => [x.cause, x.confidence])).toEqual([['unexplained', 'investigate']]);
    // A send repeated mid-period, and that older export: the repeat has lasted since 06:06 and is still reported
    // apart, with its own 10 units; the last send's 10 are left in the difference, and are not called sent twice.
    const both = run(jan, exportedAt('2026-01-31T22:00:00Z'), [...sends.slice(0, 30), rec('auto:again', 'cus_a', '10', '2026-01-31T06:06:00Z'), ...sends.slice(30, 47)]);
    expect(both.discrepancies.map((x) => [x.cause, x.confidence, x.impact.amountMinor]).sort()).toEqual([['sent_ahead_of_usage', 'investigate', -100], ['unexplained', 'investigate', -100]]);
    expect(both.discrepancies.find((x) => x.cause === 'sent_ahead_of_usage')!.title).toContain('From 2026-01-31T06:06:00Z, 10 more units had been sent for cus_a');
    // In a test recording the same excess is still potential, as a count above the records, and not called sent twice.
    const tested = run(jan, exportedAt('2026-01-31T22:00:00Z'), sends.slice(0, 47), { submittedByRecorder: true });
    expect(tested.discrepancies.map((x) => [x.cause, x.confidence, x.impact.amountMinor])).toEqual([['provider_excess', 'potential', -100]]);
  });

  it('reads the ledger and the send log once for the run, not once for each customer', () => {
    // 60 customers whose totals agree: the times are still read for each, from lists made in one pass.
    const counting = <T,>(list: T[]) => {
      let passes = 0;
      const out = Object.assign([...list], { passes: () => passes });
      const iterate = out[Symbol.iterator].bind(out);
      Object.defineProperty(out, Symbol.iterator, { value: () => { passes++; return iterate(); } });
      return out;
    };
    const passesFor = (customers: number) => {
      const names = Array.from({ length: customers }, (_, i) => `cus_${i}`);
      const usage = counting(parseLedger(['customer,quantity,timestamp', ...names.flatMap((c) => hours('2026-01-10T00:30:00Z', 6).map((t) => `${c},10,${t.toISOString()}`))].join('\n'), 'ledger.csv'));
      const recorded = names.flatMap((c) => hours('2026-01-10T01:05:00Z', 6).map((t, i) => rec(`auto:${c}:${i}`, c, '10', t.toISOString())));
      const submitted = counting(submittedFromRecording(file, recorded, jan, 'send.jsonl'));
      const r = reconcileRevenue({ period: jan, plan, aggregation: 'sum', usage, usageSource: 'ledger.csv', detectedAt: '2026-03-02T00:00:00Z', submitted, submittedSource: 'send.jsonl', rules: { ...resolveMeter(file), provider: 'stripe' } } as AssuranceInput);
      expect(r.discrepancies).toEqual([]);
      expect(r.summary.customers).toBe(customers);
      return [usage.passes(), submitted.passes()];
    };
    expect(passesFor(60)).toEqual(passesFor(2));
  });

  it('a sender that dates each hour\'s total at the hour\'s start is ahead of the records at every send: not read as sent twice', () => {
    // Usage at half past; each send carries the hour's 10 units dated at the hour's start, so it is 10 ahead when sent.
    const ahead = hours('2026-01-30T00:00:00Z', 48).map((t, i) => rec(`auto:${i + 1}`, 'cus_a', '10', t.toISOString()));
    const r = run(jan, ledgerRows, ahead);
    expect(r.discrepancies).toEqual([]);
    // The same sender with one hour sent twice: nothing can be read from the times, and the total says so as before.
    const twice = run(jan, ledgerRows, [...ahead, rec('auto:again', 'cus_a', '10', '2026-01-31T06:00:00Z')]);
    expect(twice.discrepancies.map((d) => [d.cause, d.confidence, d.impact.amountMinor])).toEqual([['unexplained', 'investigate', -100]]);
  });

  it('a test recording: what the recorder counted twice is potential over-billing, and the tail is still to investigate', () => {
    const twice = [...sends.slice(0, 30), rec('auto:again', 'cus_a', '10', '2026-01-31T06:06:00Z'), ...sends.slice(30)];
    const r = run(jan, ledgerRows, twice, { submittedByRecorder: true });
    expect(r.discrepancies.map((x) => [x.cause, x.category, x.confidence, x.impact.amountMinor])).toEqual([['period_tail', 'delayed_usage', 'investigate', 100], ['sent_ahead_of_usage', 'not_in_ledger', 'potential', -100]]);
    expect(r.discrepancies[1]!.title).toContain('which the recorder, as the provider in this test, counted twice');
    expect(r.discrepancies[1]!.recovery).toMatchObject({ action: 'investigate' });
    expect(r.summary.byConfidence.confirmed).toBe(0);
  });

  it('says nothing about place when a ledger row has no time', () => {
    const r = run(jan, [...ledgerRows, 'cus_a,5,'], sends);
    expect(r.discrepancies.every((x) => x.cause === 'unexplained')).toBe(true);
  });
});

describe('a test recording whose events carry identifiers: an event the records lack', () => {
  // The application sends e2 again under a new identifier and a new time: nothing in the ledger matches it.
  const ledger = ['id,customer,quantity,timestamp', 'e1,cus_a,100,2026-01-10T10:00:00Z', 'e2,cus_a,40,2026-01-10T11:00:00Z'];
  const sent = [rec('e1', 'cus_a', '100', '2026-01-10T10:00:00Z'), rec('e2', 'cus_a', '40', '2026-01-10T11:00:00Z'), rec('e2-again', 'cus_a', '40', '2026-01-10T11:07:00Z')];

  it('is potential over-billing where the recorder answered as the provider, and fails a default run', () => {
    const r = run(jan, ledger, sent, { submittedByRecorder: true });
    expect(r.discrepancies.map((d) => [d.cause, d.category, d.confidence, d.impact.amountMinor])).toEqual([['not_in_ledger', 'not_in_ledger', 'potential', -400]]);
    const details = r.discrepancies[0]!.evidence.map((e) => e.detail);
    expect(details).toEqual(expect.arrayContaining([expect.stringMatching(/^a test: Kirbege's recorder answered every request as the provider/), expect.stringMatching(/^potential, not confirmed: it is an over-charge only if your records hold all of cus_a's billable usage/)]));
    expect(r.summary.byConfidence.confirmed).toBe(0);
    expect(r.discrepancies[0]!.recovery).toMatchObject({ action: 'investigate' });
  });

  it('stays to investigate from a production send log, which nothing answered as the provider', () => {
    const r = run(jan, ledger, sent);
    expect(r.discrepancies.map((d) => [d.cause, d.confidence, d.impact.amountMinor])).toEqual([['not_in_ledger', 'investigate', -400]]);
  });

  it('is no over-billing once a negative send took the repeat back: the recorder counted what the records hold', () => {
    const fixed = [...sent, rec('e2-fix', 'cus_a', '-40', '2026-01-10T12:00:00Z')];
    const r = run(jan, ledger, fixed, { submittedByRecorder: true });
    expect(r.discrepancies).toEqual([]);
    expect(r.warnings).toContain('1 negative send for cus_a (40 units) is not in the ledger, and takes back what the send counted beyond the ledger added (40 units): the recorder, as the provider in this test, counted 140 for cus_a with both in, so neither is reported.');
    // The same from a production send log: nothing is withdrawn, since nothing answered as the provider.
    expect(run(jan, ledger, fixed).discrepancies.map((d) => [d.cause, d.confidence, d.impact.amountMinor])).toEqual([['not_in_ledger', 'investigate', -400], ['not_in_ledger', 'investigate', 400]]);
  });

  it('is not claimed where negative sends took back only a part: which send is still counted is not known', () => {
    const r = run(jan, ledger, [...sent, rec('e2-third', 'cus_a', '40', '2026-01-10T11:09:00Z'), rec('e2-fix', 'cus_a', '-40', '2026-01-10T12:00:00Z')], { submittedByRecorder: true });
    expect(r.discrepancies.map((d) => [d.cause, d.confidence, d.impact.amountMinor]).sort()).toEqual([['not_in_ledger', 'investigate', -400], ['not_in_ledger', 'investigate', -400], ['not_in_ledger', 'investigate', 400]]);
    expect(r.summary.byConfidence.potential).toBe(0);
  });

  it('stays potential beside an event that was never sent: the two are different events, and are not netted', () => {
    // The recorder counted e2-again and never received e3. Its count equals the ledger, and both findings stand: in a
    // test nothing reaches the recorder another way, so "never sent" is what happened and not a reading of a log.
    const r = run(jan, [...ledger, 'e3,cus_a,40,2026-01-10T13:00:00Z'], sent, { submittedByRecorder: true });
    expect(r.discrepancies.map((d) => [d.cause, d.confidence, d.impact.amountMinor]).sort()).toEqual([['never_sent', expect.any(String), 400], ['not_in_ledger', 'potential', -400]]);
    expect(r.summary.byConfidence.confirmed).toBe(0);
  });

  it('is not raised for a customer the records have no row for: the export may leave them out', () => {
    const r = run(jan, ledger, [...sent.slice(0, 2), rec('x1', 'cus_new', '5', '2026-01-10T12:00:00Z')], { submittedByRecorder: true });
    expect(r.discrepancies.map((d) => [d.customer, d.cause, d.confidence])).toEqual([['cus_new', 'not_in_ledger', 'investigate']]);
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
