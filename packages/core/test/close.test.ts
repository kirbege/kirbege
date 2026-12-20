import { describe, expect, it } from 'vitest';
import { closeWindow, formatAssurance, formatAssuranceMarkdown, METER_PROFILES, parseLedger, resolvePeriod, type SubmittedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

// February, Stripe-like rules: the invoice closes an hour after the period ends.
const period = { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' };
const plan = { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const rules = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 3600 };
const sent = (id: string, timestamp: string, receivedAt: string, quantity = '100'): SubmittedEvent => ({ id, customer: 'acme', quantity, timestamp, receivedAt, status: 'counted', message: 'counted' });

function run(ledger: string, submitted: SubmittedEvent[], now: string, extra: Partial<Parameters<typeof reconcileRevenue>[0]> = {}) {
  const r = reconcileRevenue({
    period, plan, aggregation: 'sum', usage: parseLedger(`id,customer,quantity,timestamp\n${ledger}`, 'ledger.csv'),
    submitted, submittedSource: 'send.jsonl', detectedAt: now, rules, ...extra,
  });
  r.close = closeWindow(r, { rules, submitted, now: new Date(now) });
  return r;
}

describe('before the invoice closes', () => {
  it('lists what can still be fixed the normal way, with the close time and how long is left', () => {
    // e2 was never sent; the period has ended and the invoice closes at 01:00.
    // The provider's count (100) confirms the send log: e2 is missing from both.
    const r = run('e1,acme,100,2026-02-10T10:00:00Z\ne2,acme,500,2026-02-11T10:00:00Z\n', [sent('e1', '2026-02-10T10:00:00Z', '2026-02-10T10:00:02Z')], '2026-03-01T00:20:00Z', { providerTotals: { acme: '100' }, providerSource: 'stripe' });
    expect(r.close).toMatchObject({ closesAt: '2026-03-01T01:00:00Z', state: 'grace', fixableUnderMinor: 5000, fixableOverMinor: 0 });
    expect(r.close!.fixable).toEqual([expect.objectContaining({ customer: 'acme', action: 'resend', deadline: '2026-03-01T01:00:00Z', confidence: 'confirmed', amountMinor: 5000 })]);
    const text = formatAssurance(r);
    expect(text).toContain("Stripe closes this period's invoice at 2026-03-01 01:00 UTC, in 40m (grace 1h; the period has ended).");
    expect(text).toContain('Fix before then, the normal way (1): 50.00 USD not billed, confirmed:');
    expect(text).toContain('2026-03-01 01:00 UTC · acme · send the usage (50.00 USD not billed)');
    expect(formatAssuranceMarkdown(r)).toContain("**Stripe closes this period's invoice at 2026-03-01 01:00 UTC.** 1 finding can still be fixed the normal way before then (50.00 USD not billed, confirmed).");
    // After the close, the same finding is billed by hand: nothing is left to fix the normal way.
    const after = run('e1,acme,100,2026-02-10T10:00:00Z\ne2,acme,500,2026-02-11T10:00:00Z\n', [sent('e1', '2026-02-10T10:00:00Z', '2026-02-10T10:00:02Z')], '2026-03-01T02:00:00Z');
    expect(after.close).toMatchObject({ state: 'closed', fixable: [] });
    expect(formatAssurance(after)).toContain("Stripe closed this period's invoice at 2026-03-01 01:00 UTC (grace 1h): usage sent for it now is not billed");
  });

  it('the Markdown line gives over-billing that can still be corrected beside usage not billed', () => {
    // free-1 is not billable in your records. It was sent four hours ago and counted: Stripe still takes a cancellation.
    const r = reconcileRevenue({
      period, plan, aggregation: 'sum', detectedAt: '2026-03-01T00:20:00Z', rules, providerTotals: { acme: '300' }, providerSource: 'stripe',
      usage: parseLedger('id,customer,quantity,timestamp,billable\ne1,acme,100,2026-02-10T10:00:00Z,true\nfree-1,acme,200,2026-02-28T20:00:00Z,false\n', 'ledger.csv'),
      submitted: [sent('e1', '2026-02-10T10:00:00Z', '2026-02-10T10:00:02Z'), sent('free-1', '2026-02-28T20:00:00Z', '2026-02-28T20:00:02Z', '200')], submittedSource: 'send.jsonl',
      invoices: [{ id: 'in_1', customer: 'acme', period, currency: 'usd', status: 'draft', lines: [{ id: 'u', kind: 'usage', quantity: '300', amountMinor: 3000 }], totalMinor: 3000 }],
    });
    r.close = closeWindow(r, { rules, submitted: [], now: new Date('2026-03-01T00:20:00Z') });
    expect(r.close).toMatchObject({ fixableUnderMinor: 0, fixableOverMinor: 2000 });
    expect(formatAssuranceMarkdown(r)).toContain('before then (20.00 USD over-billed, confirmed).');
  });

  it('an event newer than the send log is not yet a loss: potential, not "never sent"', () => {
    const log = [sent('e1', '2026-02-27T23:00:00Z', '2026-02-27T23:00:05Z')];
    // e2 happened 10 minutes after the log's last event, 20 minutes before the run: it may be on its way.
    const r = run('e1,acme,100,2026-02-27T23:00:00Z\ne2,acme,300,2026-02-27T23:10:00Z\n', log, '2026-02-27T23:30:00Z');
    const d = r.discrepancies.find((x) => x.evidence.some((e) => e.ref === 'e2'))!;
    expect(d).toMatchObject({ cause: 'not_yet_sent', confidence: 'potential', category: 'delayed_usage' });
    expect(r.summary.confirmedUnderBilledMinor).toBe(0);
    expect(r.close!.notYetSent).toEqual({ events: 1, amountMinor: 3000 });
    expect(formatAssurance(r)).toContain('Not in the send log yet: 1 event (30.00 USD), newer than its last event');
    // Two days later it is still missing: older than any delivery seen, so it was never sent, and the report says the
    // send log may simply have been copied too early.
    const later = run('e1,acme,100,2026-02-27T23:00:00Z\ne2,acme,300,2026-02-27T23:10:00Z\n', log, '2026-03-01T00:30:00Z');
    // With only the send log, that is potential: the log may have been copied before e2 went out.
    expect(later.discrepancies.find((x) => x.evidence.some((e) => e.ref === 'e2'))).toMatchObject({ cause: 'never_sent', confidence: 'potential' });
    expect(later.summary.confirmedUnderBilledMinor).toBe(0);
    expect(later.warnings.join('\n')).toMatch(/The send log ends at 2026-02-27T23:00:05Z, but the ledger has 1 later event that is not in it\. They are potential, not confirmed/);
  });

  it('after the send log ends, what the provider counted decides: a shortfall confirms, a full count withdraws', () => {
    const log = [sent('e1', '2026-02-10T10:00:00Z', '2026-02-10T10:00:05Z')];
    const ledger = 'e1,acme,100,2026-02-10T10:00:00Z\ne2,acme,300,2026-02-27T23:10:00Z\n';
    const short = run(ledger, log, '2026-03-01T00:30:00Z', { providerTotals: { acme: '100' }, providerSource: 'stripe' });
    const d = short.discrepancies.find((x) => x.evidence.some((e) => e.ref === 'e2'))!;
    expect(d).toMatchObject({ cause: 'never_sent', confidence: 'confirmed' });
    expect(d.evidence.map((e) => e.detail).join('\n')).toContain('the provider counted 100 for acme, 300 below the ledger');
    expect(short.summary.confirmedUnderBilledMinor).toBe(3000);
    // The provider counted all 400: e2 was sent after the log was copied. No finding, no money, one warning.
    const full = run(ledger, log, '2026-03-01T00:30:00Z', { providerTotals: { acme: '400' }, providerSource: 'stripe' });
    expect(full.discrepancies).toEqual([]);
    expect(full.warnings.join('\n')).toContain("1 event for acme after the send log's end is not in the send log, but the provider counted acme's full usage");
    // A partial shortfall (150 of 300) neither confirms nor withdraws it.
    const partial = run(ledger, log, '2026-03-01T00:30:00Z', { providerTotals: { acme: '250' }, providerSource: 'stripe' });
    const unproven = partial.discrepancies.find((x) => x.evidence.some((e) => e.ref === 'e2'))!;
    expect(unproven).toMatchObject({ confidence: 'potential' });
    // Advice that moves money waits for proof; the confirmed one is an instruction.
    expect(unproven.recovery!.text).toMatch(/^Not proven yet: confirm it with the provider first\. Once confirmed: /);
    expect(d.recovery!.text).not.toMatch(/Not proven yet/);
    expect(partial.summary.confirmedUnderBilledMinor).toBe(0);
  });

  it('measures delivery time, and warns when it is longer than the grace period', () => {
    const log = [
      ...Array.from({ length: 18 }, (_, i) => sent(`f${i}`, '2026-02-10T10:00:00Z', '2026-02-10T10:00:04Z')),
      sent('s1', '2026-02-12T10:00:00Z', '2026-02-12T13:00:00Z'),
      // The period's last usage, three hours late: after the 01:00 close.
      sent('s2', '2026-02-28T23:30:00Z', '2026-03-01T02:30:00Z'),
    ];
    const ledger = log.map((e) => `${e.id},acme,100,${e.timestamp}`).join('\n');
    const r = run(`${ledger}\n`, log, '2026-03-01T03:00:00Z');
    expect(r.close!.delivery).toEqual({
      events: 20, p50Seconds: 4, p95Seconds: 10800, maxSeconds: 10800, afterClose: 1,
      slowest: [{ id: 's1', customer: 'acme', seconds: 10800 }, { id: 's2', customer: 'acme', seconds: 10800 }, { id: 'f0', customer: 'acme', seconds: 4 }],
    });
    const notes = r.close!.notes.join('\n');
    expect(notes).toContain('5% of events take longer than 3h to reach Stripe, more than the 1h grace period: usage from the last 2h of a period is often too late for its invoice and never billed.');
    expect(notes).toContain('lengthen the finalization grace period in Stripe\'s Billing settings (up to 72 hours)');
    expect(notes).toContain('1 event for this period reached Stripe after the invoice closed (2026-03-01T01:00:00Z)');
    expect(formatAssurance(r)).toContain('Delivery to Stripe: 20 events · median 4s · 95% within 3h · slowest 3h (s1, acme)');
  });

  it('a finalized invoice closes the window early: its usage is fixed by hand, not resent', () => {
    const invoices = [{ id: 'in_1', customer: 'acme', period, currency: 'usd', status: 'open', totalMinor: 1000, lines: [{ id: 'l1', kind: 'usage' as const, quantity: '100', amountMinor: 1000 }], source: 'inv' }];
    const r = run('e1,acme,100,2026-02-10T10:00:00Z\ne2,acme,500,2026-02-11T10:00:00Z\n', [sent('e1', '2026-02-10T10:00:00Z', '2026-02-10T10:00:02Z')], '2026-02-20T00:00:00Z', { invoices, invoicesSource: 'inv' });
    expect(r.customers[0]!.invoiceFinalized).toBe(true);
    expect(r.close).toMatchObject({ state: 'closed', fixable: [] });
    expect(formatAssurance(r)).toContain("Stripe has already finalized this period's invoices, before the usual close at 2026-03-01 01:00 UTC");
  });

  it('says when the grace period is not set for a provider that has one per account', () => {
    const r = reconcileRevenue({ period, plan, aggregation: 'sum', usage: [], detectedAt: '2026-02-20T00:00:00Z' });
    const c = closeWindow(r, { rules: { provider: 'lago', maxEventAgeDays: 3650, cancelWindowHours: null, lateArrivalGraceSeconds: 0 }, now: new Date('2026-02-20T00:00:00Z') });
    expect(c.notes).toEqual(["The grace period is 0 (meter.lateArrivalGraceSeconds): set it to your Lago account's, or the close time here is too early."]);
    expect(c.state).toBe('period_open');
  });
});

describe('--period closing and the Stripe grace period', () => {
  it('is last month until its invoice closes, then this month', () => {
    expect(resolvePeriod('closing', new Date('2026-03-01T00:30:00Z'), { graceSeconds: 3600 })).toEqual({ start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' });
    expect(resolvePeriod('closing', new Date('2026-03-01T01:00:00Z'), { graceSeconds: 3600 })).toEqual({ start: '2026-03-01T00:00:00Z', end: '2026-04-01T00:00:00Z' });
    expect(resolvePeriod('closing', new Date('2026-03-15T00:00:00Z'))).toEqual({ start: '2026-03-01T00:00:00Z', end: '2026-04-01T00:00:00Z' });
  });

  it('Stripe invoices close an hour after the period by default (the documented finalization grace period)', () => {
    expect(METER_PROFILES.stripe.lateArrivalGraceSeconds).toBe(3600);
  });
});

describe('delivery with few events', () => {
  it('counts the slow events instead of quoting a percentile', () => {
    const ids = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7'];
    const ledger = ids.map((id, i) => `${id},acme,100,2026-02-1${i}T10:00:00Z`).join('\n') + '\n';
    // Six arrive in seconds; one arrives three days late.
    const log = ids.map((id, i) => sent(id, `2026-02-1${i}T10:00:00Z`, i === 6 ? '2026-02-19T10:00:00Z' : `2026-02-1${i}T10:00:04Z`));
    const r = run(ledger, log, '2026-03-02T00:00:00Z');
    const text = formatAssurance(r);
    expect(text).toContain('Delivery to Stripe: 7 events · median 4s · slowest 3 days (e7, acme)');
    expect(text).not.toContain('95% within');
    expect(text).toContain('1 of 7 events took longer than the 1h grace period to reach Stripe (the slowest 3 days, e7): that looks like a backlog');
    expect(text).not.toContain('5% of events');
  });

  it('does not measure the delivery of events sent with no time of their own, and says what that costs', () => {
    // The provider dates such an event when it arrives: its "time" and its arrival are the same instant.
    const undated = (id: string, at: string): SubmittedEvent => ({ ...sent(id, at, at), timeAssumed: true });
    const ledger = 'e1,acme,100,2026-02-10T10:00:00Z\ne2,acme,100,2026-02-11T10:00:00Z\ne3,acme,100,2026-02-12T10:00:00Z\n';
    const r = run(ledger, [undated('e1', '2026-02-10T10:00:01Z'), undated('e2', '2026-02-11T10:00:01Z'), sent('e3', '2026-02-12T10:00:00Z', '2026-02-12T10:00:04Z')], '2026-03-02T00:00:00Z');
    expect(r.close!.delivery).toMatchObject({ events: 1, maxSeconds: 4 });
    expect(r.close!.notes).toContain("2 events were sent with no time of their own, so Stripe dated them on arrival: how long they took cannot be measured, and usage that waits in a queue or a retry across the end of a period is billed in the next one. Send the time the usage happened as the event's timestamp.");
    const one = run('e1,acme,100,2026-02-10T10:00:00Z\n', [undated('e1', '2026-02-10T10:00:01Z')], '2026-03-02T00:00:00Z');
    expect(one.close!.delivery).toBeUndefined();
    expect(one.close!.notes[0]).toMatch(/^1 event was sent with no time of its own, so Stripe dated it on arrival: how long it took cannot be measured/);
    expect(formatAssurance(one)).not.toContain('Delivery to Stripe');
    // Every event with its own time: nothing is said.
    expect(run('e3,acme,100,2026-02-12T10:00:00Z\n', [sent('e3', '2026-02-12T10:00:00Z', '2026-02-12T10:00:04Z')], '2026-03-02T00:00:00Z').close!.notes.join(' ')).not.toContain('no time of');
  });

  it('quotes the percentile from 20 events on', () => {
    const ids = Array.from({ length: 20 }, (_, i) => `e${i}`);
    const ledger = ids.map((id) => `${id},acme,100,2026-02-10T10:00:00Z`).join('\n') + '\n';
    const r = run(ledger, ids.map((id) => sent(id, '2026-02-10T10:00:00Z', '2026-02-10T10:00:04Z')), '2026-03-02T00:00:00Z');
    expect(formatAssurance(r)).toContain('Delivery to Stripe: 20 events · median 4s · 95% within 4s · slowest 4s');
  });
});
