/**
 * Price changes inside a period: the parts (priceSegments, segmentOf) and, for Stripe, the advice for the part before
 * a change. Stripe bills that part when the change is made (verified in test mode, 2026-12-05;
 * docs/stripe-verification.md), so usage for it can be sent the normal way only until the change.
 */
import { describe, expect, it } from 'vitest';
import { PRICE_SEGMENT_KEY, priceSegments, segmentOf, stripePriceChangeRecovery, type AssuranceReport, type Discrepancy } from '../src/index.js';

const period = { start: '2027-03-01T00:00:00Z', end: '2027-04-01T00:00:00Z' };
const segments = priceSegments(period, 'a', [{ from: '2027-03-10T00:00:00Z', plan: 'b' }]);

describe('priceSegments', () => {
  it('splits at each change inside the period; a change before it sets the plan in force; one outside does nothing', () => {
    expect(segments).toEqual([
      { label: '2027-03-01T00:00:00Z', plan: 'a', start: '2027-03-01T00:00:00Z', end: '2027-03-10T00:00:00Z' },
      { label: '2027-03-10T00:00:00Z', plan: 'b', start: '2027-03-10T00:00:00Z', end: '2027-04-01T00:00:00Z' },
    ]);
    expect(priceSegments(period, 'a', [{ from: '2027-04-01T00:00:00Z', plan: 'c' }, { from: '2027-02-01T00:00:00Z', plan: 'b' }]).map((s) => s.plan)).toEqual(['b']);
    expect(segmentOf(segments, '2027-03-09T23:59:59Z')?.plan).toBe('a');
    expect(segmentOf(segments, '2027-03-10T00:00:00Z')?.plan).toBe('b');
    expect(segmentOf(segments, '2027-04-01T00:00:00Z')).toBeNull();
    expect(segmentOf(segments, undefined)).toBeNull();
  });
});

const finding = (value: string, recovery: Discrepancy['recovery'], over: Partial<Discrepancy> = {}): Discrepancy => ({
  id: `disc_${value}`, category: 'missing_usage', severity: 'medium', confidence: 'confirmed', customer: 'cus_a', title: 't', expected: '1', actual: '0',
  measure: 'units', impact: { amountMinor: 400, amount: '4.00', currency: 'usd', direction: 'under', method: 'm' }, evidence: [], detectedAt: '2027-03-09T00:00:00Z',
  status: 'open', dimension: { key: PRICE_SEGMENT_KEY, value }, cause: 'never_sent', group: 'grp_1', ...(recovery ? { recovery } : {}), ...over,
} as Discrepancy);
const report = (ds: Discrepancy[]) => ({ discrepancies: ds }) as AssuranceReport;
const RESEND = { action: 'resend' as const, deadline: '2027-04-01T01:00:00Z', identifier: 'e2', text: 'Send it now with its original identifier (e2) by 2027-04-01 01:00 UTC: Stripe then bills it on this period\'s invoice (4.00 USD).' };

describe('stripePriceChangeRecovery', () => {
  it('before the change: the deadline is the change, and the advice says why', () => {
    const [d] = stripePriceChangeRecovery(report([finding(segments[0]!.label, RESEND)]), segments, new Date('2027-03-09T00:00:00Z')).discrepancies;
    expect(d!.recovery).toEqual({ ...RESEND, deadline: '2027-03-10T00:00:00Z', text: 'Send it now with its original identifier (e2) by 2027-03-10 00:00 UTC: Stripe bills the usage before a price change when the change is made (4.00 USD).' });
  });

  it('after the change: billed by hand, with no deadline or identifier left to act on', () => {
    const [d] = stripePriceChangeRecovery(report([finding(segments[0]!.label, RESEND, { customerName: 'Acme' })]), segments, new Date('2027-03-12T00:00:00Z')).discrepancies;
    expect(d!.recovery).toEqual({ action: 'invoice_item', text: 'Too late to send it the normal way: Stripe billed the usage before the price change when the change was made (2027-03-10 00:00 UTC), so usage for that part sent now is not billed. Bill 4.00 USD by hand, as an invoice item on the next invoice for Acme (cus_a).' });
  });

  it('a finding not yet proven keeps the caution; the generic "too late" advice gets the reason', () => {
    const tooLate = { action: 'invoice_item' as const, text: 'Not proven yet: confirm it with the provider first. Once confirmed: Too late to send it the normal way: the period\'s invoice has closed or the event is past the age limit. Bill 4.00 USD by hand.' };
    const [d] = stripePriceChangeRecovery(report([finding(segments[0]!.label, tooLate, { confidence: 'potential', impact: { amountMinor: 400, amount: null, currency: 'usd', direction: 'under', method: 'm' } as never })]), segments, new Date('2027-03-09T00:00:00Z')).discrepancies;
    expect(d!.recovery!.text).toBe('Not proven yet: confirm it with the provider first. Once confirmed: Too late to send it the normal way: Stripe billed the usage before the price change when the change was made (2027-03-10 00:00 UTC), so usage for that part sent now is not billed. Bill the amount by hand, as an invoice item on the next invoice for cus_a.');
  });

  it('leaves the last part, other advice, other dimensions and findings without advice as they are', () => {
    const credit = { action: 'credit' as const, text: 'Credit it.' };
    const ds = [
      finding(segments[1]!.label, RESEND),
      finding(segments[0]!.label, credit),
      finding(segments[0]!.label, RESEND, { dimension: { key: 'model', value: segments[0]!.label } }),
      finding(segments[0]!.label, undefined),
      finding('2027-02-01T00:00:00Z', RESEND),
    ];
    expect(stripePriceChangeRecovery(report(ds), segments, new Date('2027-03-12T00:00:00Z')).discrepancies).toEqual(ds);
    expect(stripePriceChangeRecovery(report(ds), [], new Date('2027-03-12T00:00:00Z')).discrepancies).toEqual(ds);
  });
});
