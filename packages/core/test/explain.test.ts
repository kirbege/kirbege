/** Findings in plain words (explain.ts): built by Kirbege, so a model only narrates them. */
import { describe, expect, it } from 'vitest';
import { explainFinding, explainInputOf, type ExplainInput } from '../src/explain.js';
import { parseLedger } from '../src/index.js';
import { reconcileRevenue } from './known.js';

const base: ExplainInput = {
  id: 'disc_1', title: 'Event evt_3 was never sent to the provider', category: 'missing_usage', confidence: 'confirmed', customer: 'cus_a', customerName: 'Acme',
  period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, amountMinor: 12345, currency: 'usd', minorUnitDigits: 2,
  evidence: [{ kind: 'ledger', ref: 'evt_3', detail: 'cus_a: 500 at 2026-01-10' }, { kind: 'submitted', ref: 'evt_3', detail: 'no request with this identifier was sent' }],
  recovery: { text: 'Send it now with its original identifier (evt_3) by 2026-02-01.', deadline: '2026-02-01T00:00:00Z' }, status: 'new',
};

describe('explainFinding', () => {
  it('a confirmed loss: what, how sure, how much, the evidence and the next step', () => {
    const e = explainFinding(base);
    expect(e).toEqual({
      id: 'disc_1',
      summary: 'Missing usage for Acme (cus_a), billing period 2026-01-01 to 2026-02-01: Event evt_3 was never sent to the provider.',
      certainty: 'Confirmed: your own data proves this difference.',
      money: '123.45 USD of revenue not billed.',
      evidence: ['Your usage records (evt_3): cus_a: 500 at 2026-01-10', 'Sent to the provider (evt_3): no request with this identifier was sent'],
      next: 'Send it now with its original identifier (evt_3) by 2026-02-01. Deadline: 2026-02-01T00:00:00Z.',
      caveats: [
        'Amounts and confidence come from Kirbege. Do not recompute them, round them differently, or present a potential or investigate finding as a confirmed loss.',
        'Kirbege only reads billing data. It has not sent, cancelled, refunded or invoiced anything; any recovery step needs a person to carry it out.',
      ],
      text: [
        'Missing usage for Acme (cus_a), billing period 2026-01-01 to 2026-02-01: Event evt_3 was never sent to the provider.',
        'Confirmed: your own data proves this difference.', '123.45 USD of revenue not billed.',
        'Evidence:\n- Your usage records (evt_3): cus_a: 500 at 2026-01-10\n- Sent to the provider (evt_3): no request with this identifier was sent',
        'Next: Send it now with its original identifier (evt_3) by 2026-02-01. Deadline: 2026-02-01T00:00:00Z.',
      ].join('\n'),
    });
  });

  it('never presents a potential or investigate finding as a loss', () => {
    expect(explainFinding({ ...base, confidence: 'potential' })).toMatchObject({
      certainty: "Potential: this rests on Kirbege's model of the provider's rules, on a match, or on your records being complete (the evidence says which), so it is not a confirmed loss until checked.",
      money: 'Possibly 123.45 USD of revenue not billed; not counted as a confirmed loss.',
    });
    expect(explainFinding({ ...base, confidence: 'investigate', amountMinor: -500 })).toMatchObject({
      certainty: 'Investigate: Kirbege cannot explain this difference, so it is not counted as money lost or owed.',
      money: 'Sized at 5.00 USD billed too much (owed back to the customer), but not counted as money lost or owed until explained.',
    });
  });

  it('over-billing, nothing, and no amount; no name, no evidence, no recovery; the status in words', () => {
    expect(explainFinding({ ...base, amountMinor: -500 }).money).toBe('5.00 USD billed too much (owed back to the customer).');
    expect(explainFinding({ ...base, amountMinor: 0 }).money).toBe('No money on its own: the units fall within an allowance or minimum charge, or are worth less than the smallest unit of the currency (the total for the cause then counts them).');
    expect(explainFinding({ ...base, amountMinor: null }).money).toBe('Not priced: Kirbege could not put an amount on it.');
    expect(explainFinding({ ...base, amountMinor: 5, currency: 'jpy', minorUnitDigits: 0 }).money).toBe('5 JPY of revenue not billed.');
    const bare = explainFinding({ ...base, customerName: null, evidence: [{ kind: 'weird', ref: 'r', detail: 'd' }], recovery: null, status: 'accepted_risk', category: 'odd_category' });
    expect(bare.summary).toBe('odd_category for cus_a, billing period 2026-01-01 to 2026-02-01: Event evt_3 was never sent to the provider.');
    expect(bare.evidence).toEqual(['weird (r): d']);
    expect(bare.next).toBe('Kirbege gives no recovery step for this finding.');
    expect(bare.certainty).toBe('Confirmed: your own data proves this difference. It is marked as accepted risk (written off).');
    expect(explainFinding({ ...base, evidence: [] }).text).toContain('\nNo evidence recorded.\n');
    expect(explainFinding({ ...base, recovery: { text: 'Do it.' } }).next).toBe('Do it.');
    expect(explainFinding({ ...base, status: 'unknown_status' }).certainty).toBe('Confirmed: your own data proves this difference.');
  });

  it('explains a real report\'s findings, with the report\'s own numbers', () => {
    const plan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
    const report = reconcileRevenue({
      period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, plan, aggregation: 'sum',
      usage: parseLedger('customer,quantity,timestamp,id\ncus_a,100,2026-01-05T00:00:00Z,e1\n'), providerTotals: { cus_a: '60' }, detectedAt: '2026-02-03T00:00:00Z',
    });
    const d = report.discrepancies[0]!;
    const e = explainFinding(explainInputOf(d, report.minorUnitDigits));
    expect(e.id).toBe(d.id);
    expect(e.money).toBe('4.00 USD of revenue not billed.');
    expect(e.next).toContain(d.recovery!.text);
  });
});
