import { describe, expect, it } from 'vitest';
import { formatAssurance, parseLedger, parseTestFile, recoveryFor, submittedFromRecording, type RecordedEvent } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const STRIPE = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 0 };
const day = 86_400_000;
const periodEnd = Date.parse('2026-02-01T00:00:00Z');
const base = { periodEnd, rules: STRIPE, customer: 'Acme (acct_1)', amount: '100.00 USD', amountMinor: 10000, unitsText: '500 tokens' };

describe('recoveryFor', () => {
  it('an event never sent can be sent until its period closes or it gets too old, whichever is first', () => {
    const now = Date.parse('2026-01-20T00:00:00Z');
    const r = recoveryFor('never_sent', { ...base, now, eventTime: Date.parse('2026-01-15T00:00:00Z'), identifier: 'evt_3' });
    expect(r).toMatchObject({ action: 'resend', deadline: '2026-02-01T00:00:00Z' });
    expect(r.text).toBe('Send it now with its original identifier (evt_3) by 2026-02-01 00:00 UTC: Stripe then bills it on this period\'s invoice (100.00 USD).');
    // An event from December: Stripe's 35-day limit comes first.
    const old = recoveryFor('never_sent', { ...base, now, eventTime: Date.parse('2025-12-20T00:00:00Z') });
    expect(old.deadline).toBe('2026-01-24T00:00:00Z');
  });

  it('after the deadline, only by hand: an invoice item on Stripe', () => {
    const r = recoveryFor('never_sent', { ...base, now: periodEnd + day, eventTime: periodEnd - 10 * day });
    expect(r.action).toBe('invoice_item');
    expect(r.text).toContain('Bill 100.00 USD by hand, as an invoice item on the next invoice for Acme (acct_1)');
  });

  it('reused identifiers are sent again under new ones', () => {
    expect(recoveryFor('shared_identifier', { ...base, now: periodEnd - 5 * day }).text).toMatch(/^Send the dropped events again, each under a new, unique identifier by/);
  });

  it('a duplicate can be cancelled within Stripe\'s 24 hours; after that, a credit', () => {
    const receivedAt = Date.parse('2026-01-20T10:00:00Z');
    const over = { ...base, amount: '−50.00 USD', amountMinor: -5000, identifier: 'retry-1', receivedAt };
    expect(recoveryFor('retry_new_identifier', { ...over, now: receivedAt + 3_600_000 })).toMatchObject({ action: 'cancel', deadline: '2026-01-21T10:00:00Z' });
    const late = recoveryFor('retry_new_identifier', { ...over, now: receivedAt + 2 * day });
    expect(late.action).toBe('credit');
    expect(late.text).toContain('Credit 50.00 USD to Acme (acct_1)');
    // Metronome has no per-event cancellation.
    expect(recoveryFor('retry_new_identifier', { ...over, rules: { ...STRIPE, provider: 'metronome', cancelWindowHours: null }, now: receivedAt + 3_600_000 }).action).toBe('credit');
  });

  it('nothing to recover inside the allowance; investigate before acting on the unexplained', () => {
    expect(recoveryFor('never_sent', { ...base, now: periodEnd - day, amountMinor: 0 }).action).toBe('none');
    expect(recoveryFor('unexplained', { ...base, now: periodEnd - day }).action).toBe('investigate');
    expect(recoveryFor('identifier_mismatch', { ...base, now: periodEnd - day }).action).toBe('none');
  });
});

describe('reports say how to recover, by when, in your words', () => {
  const file = parseTestFile({ version: 1, meter: { eventName: 'tokens', profile: 'stripe', unit: 'tokens' }, plans: { p: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.01' } } } });
  const rec = (id: string, customer: string, quantity: string, t: string): RecordedEvent => ({ id, customer, eventName: 'tokens', quantity, timestamp: t, receivedAt: t });

  it('lists deadlines first, names customers and units, and says what a prediction rests on', () => {
    const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
    const usage = parseLedger(['id,customer,name,quantity,timestamp', 'e1,acct_1,Acme Corp,500,2026-01-10T00:00:00Z', 'e2,acct_1,Acme Corp,300,2026-01-11T00:00:00Z'].join('\n'), 'l');
    const r = reconcileRevenue({
      period, aggregation: 'sum', detectedAt: '2026-01-20T00:00:00Z', unit: 'tokens',
      plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.01' } } },
      rules: { ...STRIPE, verified: true },
      usage, submitted: submittedFromRecording(file, [rec('e2', 'acct_1', '300', '2026-01-11T00:00:00Z')], period),
    });
    const d = r.discrepancies[0]!;
    expect(d).toMatchObject({ customerName: 'Acme Corp', recovery: { action: 'resend', deadline: '2026-02-01T00:00:00Z' } });
    const text = formatAssurance(r);
    expect(text).toContain('Act before:\n  2026-02-01 00:00 UTC · Acme Corp (acct_1) · send the usage (5.00 USD not billed)');
    expect(text).toContain('Confirmed · Missing usage · Acme Corp (acct_1) · not billed 5.00 USD');
    expect(text).toContain('800 tokens recorded');
    expect(text).toContain('Compared: your records against what was sent, event by event; what the provider would count (predicted from what was sent).');
    expect(text).toContain('→ How to recover: Send it now with its original identifier (e1)');
  });
});

describe('recoveryFor: finalized invoices', () => {
  it('sends the money to an invoice item, and offers no usage correction, once the invoice is finalized', () => {
    const now = periodEnd - 5 * day;
    expect(recoveryFor('provider_shortfall', { ...base, now, invoiceClosed: true })).toMatchObject({ action: 'invoice_item' });
    const over = recoveryFor('unexplained_over', { ...base, now, amount: '−100.00 USD', amountMinor: -10000, invoiceClosed: true });
    expect(over.text).not.toContain('correct the usage');
  });
});

describe('recoveryFor: the provider\'s own fix is named', () => {
  const ORB = { provider: 'orb', maxEventAgeDays: 3650, cancelWindowHours: null, lateArrivalGraceSeconds: 12 * 3600 };
  const METRONOME = { provider: 'metronome', maxEventAgeDays: 34, cancelWindowHours: null, lateArrivalGraceSeconds: 24 * 3600 };
  const over = { amount: '−100.00 USD', amountMinor: -10000 };

  it('Orb: an event past the grace period is sent in a backfill until the invoice is issued, not billed by hand', () => {
    const acct = { ...ORB, maxEventAgeDays: 0.5 };
    const under = { amount: '50.00 USD', amountMinor: 5000, identifier: 'evt_2' };
    // Three days old, the period still open: past normal ingestion, inside the backfill's reach.
    const r = recoveryFor('never_sent', { ...base, ...under, rules: acct, now: periodEnd - 2 * day, eventTime: periodEnd - 5 * day });
    expect(r).toMatchObject({ action: 'resend', deadline: '2026-02-01T12:00:00Z', identifier: 'evt_2' });
    expect(r.text).toMatch(/^Send it in an Orb backfill, closed by 2026-02-01 12:00 UTC/);
    // The same with the profile's default (no age limit stated): Orb's documented 12 hours apply.
    expect(recoveryFor('never_sent', { ...base, ...under, rules: ORB, now: periodEnd - 2 * day, eventTime: periodEnd - 5 * day }).text).toMatch(/Orb backfill/);
    // Inside the grace period: the normal way.
    expect(recoveryFor('never_sent', { ...base, ...under, rules: acct, now: periodEnd - 2 * day, eventTime: periodEnd - 2 * day - 3_600_000 }).text).toMatch(/^Send it now with its original identifier \(evt_2\)/);
    // An event Orb refused as too old is the same case.
    expect(recoveryFor('dropped:rejected:too_old', { ...base, ...under, rules: acct, now: periodEnd - 2 * day, eventTime: periodEnd - 5 * day }).text).toMatch(/Orb backfill/);
    // After the invoice is issued, or on a finalized invoice: by hand.
    expect(recoveryFor('never_sent', { ...base, ...under, rules: acct, now: periodEnd + 12 * 3_600_000, eventTime: periodEnd - 5 * day }).action).toBe('invoice_item');
    expect(recoveryFor('never_sent', { ...base, ...under, rules: acct, now: periodEnd - 2 * day, eventTime: periodEnd - 5 * day, invoiceClosed: true }).action).toBe('invoice_item');
    // Other providers keep their age limit: past it, by hand.
    expect(recoveryFor('never_sent', { ...base, ...under, rules: { ...METRONOME, maxEventAgeDays: 1 }, now: periodEnd - 2 * day, eventTime: periodEnd - 5 * day }).action).toBe('invoice_item');
    expect(recoveryFor('dropped:rejected:too_old', { ...base, ...under, rules: METRONOME, now: periodEnd - 2 * day, eventTime: periodEnd - 5 * day }).action).toBe('invoice_item');
  });

  it('Orb: a duplicate is deprecated until the invoice is issued, however long ago it arrived', () => {
    // Twenty days after it was received: far past any 24-hour window, and Orb still takes the deprecation.
    const r = recoveryFor('retry_new_identifier', { ...base, ...over, rules: ORB, now: periodEnd - 2 * day, receivedAt: periodEnd - 22 * day, identifier: 'evt_3-retry' });
    expect(r).toEqual({ action: 'cancel', deadline: '2026-02-01T12:00:00Z', identifier: 'evt_3-retry', text: 'Deprecate the duplicate event (idempotency key evt_3-retry) in Orb before 2026-02-01 12:00 UTC, when Orb issues this period\'s invoice: Orb then ignores it for billing.' });
    // An event billed though marked not billable is deprecated the same way, and is not called a duplicate.
    expect(recoveryFor('billed_non_billable', { ...base, ...over, rules: ORB, now: periodEnd - 2 * day, identifier: 'evt_9' }).text).toMatch(/^Deprecate the event \(idempotency key evt_9\)/);
    // Still possible in the grace period after the period ended; not after it, and never once the invoice is issued.
    expect(recoveryFor('retry_new_identifier', { ...base, ...over, rules: ORB, now: periodEnd + 11 * 3_600_000, identifier: 'x' }).action).toBe('cancel');
    expect(recoveryFor('retry_new_identifier', { ...base, ...over, rules: ORB, now: periodEnd + 12 * 3_600_000, identifier: 'x' }).action).toBe('credit');
    expect(recoveryFor('retry_new_identifier', { ...base, ...over, rules: ORB, now: periodEnd - 2 * day, identifier: 'x', invoiceClosed: true }).action).toBe('credit');
    // The same identifier counted twice cannot be told apart by its key, and a finding without one has nothing to name.
    expect(recoveryFor('resent_after_window', { ...base, ...over, rules: ORB, now: periodEnd - 2 * day, identifier: 'x' }).action).toBe('credit');
    expect(recoveryFor('retry_new_identifier', { ...base, ...over, rules: ORB, now: periodEnd - 2 * day }).action).toBe('credit');
    // Stripe keeps its own rule: 24 hours from receipt.
    expect(recoveryFor('retry_new_identifier', { ...base, ...over, now: periodEnd - 2 * day, receivedAt: periodEnd - 22 * day, identifier: 'x' }).action).toBe('credit');
  });

  it('a finalized Stripe invoice: the advice names the invoice revision, with the limits that decide whether it applies', () => {
    const under = recoveryFor('provider_shortfall', { ...base, now: periodEnd - 5 * day, invoiceClosed: true });
    expect(under.action).toBe('invoice_item');
    expect(under.text).toMatch(/on the next invoice for Acme \(acct_1\)\. If the period's invoice is still open \(not paid or void\), Stripe can instead replace it with a revised invoice that carries the correction; for subscription invoices, revisions are in public preview and need flexible billing mode with send_invoice collection\.$/);
    const credit = recoveryFor('unexplained_over', { ...base, ...over, now: periodEnd - 5 * day, invoiceClosed: true });
    expect(credit.text).toMatch(/^Credit 100\.00 USD to Acme \(acct_1\) \(a credit note or a balance adjustment\)\. If the period's invoice is still open/);
    // While the invoice is open, sending the usage is the fix: no revision is offered.
    expect(recoveryFor('unexplained_over', { ...base, ...over, now: periodEnd - 5 * day }).text).not.toContain('revised invoice');
    expect(under.text.length).toBeLessThan(1000); // the hub stores up to 1000 characters
  });

  it('a finalized Metronome invoice: regeneration is named for usage that was missed, not for usage counted in excess', () => {
    const under = recoveryFor('provider_shortfall', { ...base, rules: METRONOME, now: periodEnd - 5 * day, invoiceClosed: true });
    expect(under.text).toMatch(/Metronome can instead void and regenerate the finalized invoice, which rates it again with the usage it has now \(usage older than 34 days cannot be added\)\.$/);
    expect(recoveryFor('unexplained_over', { ...base, ...over, rules: METRONOME, now: periodEnd - 5 * day, invoiceClosed: true }).text).toBe('Credit 100.00 USD to Acme (acct_1) (a credit note or a balance adjustment).');
    // A provider with no such tool listed gets the advice as it was.
    expect(recoveryFor('provider_shortfall', { ...base, rules: { ...ORB, provider: 'lago' }, now: periodEnd - 5 * day, invoiceClosed: true }).text).toMatch(/on the next invoice for Acme \(acct_1\)\.$/);
  });
});
