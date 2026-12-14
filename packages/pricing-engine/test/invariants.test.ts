/**
 * The engine's own invariant checks, given broken states. No valid plan and usage break an invariant (the property
 * tests show that), so only a state built by hand can show that each check fires, on its own condition, with its own
 * message. Found by mutation testing (`npm run mutation:pricing`): a check that never ran, or ran on half its
 * condition, passed every other test.
 */
import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { checkInvariants, PricingError, type InvariantState } from '../src/calculate.js';
import type { InvoiceLine } from '../src/types.js';

const d = (v: number | string): Decimal => new Decimal(v);
const line = (kind: InvoiceLine['kind'], amountMinor: number): InvoiceLine => ({ kind, description: kind, amount: '', amountMinor, exactAmount: '' });

/**
 * A consistent invoice in USD: a zero base fee, 5.00 of usage, 1.00 of credit applied out of 1.00 held. Usage 10:
 * 2 over a cap of 8, 3 of them the allowance, 5 billed.
 */
const valid = (): InvariantState => ({
  lines: [line('base_fee', 0), line('usage', 500), line('credit', -100)],
  totalMinor: d(400),
  subtotalMinor: d(500),
  appliedMinor: d(100),
  minorFactor: d(100),
  credits: d(1),
  creditsRemaining: d(0),
  totalUsage: d(10),
  capped: d(8),
  overLimit: d(2),
  included: d(3),
  includedUsed: d(3),
  billable: d(5),
});

const broken = (what: string): RegExp =>
  new RegExp(`^Pricing invariant broken: ${what.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\. This is a bug in the pricing engine; report it with the plan and the usage\\.$`);

const expectBroken = (patch: Partial<InvariantState>, what: string): void => {
  const run = (): void => checkInvariants({ ...valid(), ...patch });
  expect(run).toThrow(PricingError);
  expect(run).toThrow(broken(what));
};

describe('pricing invariants', () => {
  it('pass on a consistent invoice, a zero-amount line included', () => {
    expect(() => checkInvariants(valid())).not.toThrow();
  });

  it('every line is a whole number of minor units', () => {
    expectBroken({ lines: [line('usage', 500.5), line('credit', -100)] }, 'every line is a whole number of minor units');
  });

  it('the total is the sum of the lines', () => {
    expectBroken({ totalMinor: d(401) }, 'total equals the sum of the lines (credit included)');
  });

  it('the subtotal is the sum of the lines before credit', () => {
    expectBroken({ subtotalMinor: d(501) }, 'subtotal equals the sum of the lines before credit');
  });

  it('only the credit line is negative, and a credit line is never zero', () => {
    expectBroken({ lines: [line('usage', 600), line('base_fee', -100)], totalMinor: d(500) }, 'only the credit line is negative');
    expectBroken({ lines: [line('usage', 500), line('credit', 0)], totalMinor: d(500), appliedMinor: d(0), creditsRemaining: d(1) }, 'only the credit line is negative');
  });

  it('the total is never negative', () => {
    expectBroken({ lines: [line('usage', 100), line('credit', -200)], totalMinor: d(-100), subtotalMinor: d(100) }, 'total is never negative');
  });

  it('credit applied never exceeds the credit held, on either measure', () => {
    expectBroken({ appliedMinor: d(200) }, 'credit applied never exceeds the credit available');
    expectBroken({ creditsRemaining: d(-1) }, 'credit applied never exceeds the credit available');
  });

  it('the capped usage is never above the usage, and nothing is negative over the cap', () => {
    expectBroken({ capped: d(11) }, 'cappedUsage ≤ totalUsage');
    expectBroken({ overLimit: d(-1) }, 'cappedUsage ≤ totalUsage');
  });

  it('the billed units are within the capped usage, and the allowance used within the allowance', () => {
    expectBroken({ billable: d(9) }, 'billableUnits ≤ cappedUsage, and the allowance used ≤ the allowance');
    expectBroken({ included: d(2) }, 'billableUnits ≤ cappedUsage, and the allowance used ≤ the allowance');
  });

  it('billed, allowance and over the cap add up to the usage', () => {
    expectBroken({ overLimit: d(1) }, 'billable + allowance used + over the cap = total usage');
  });
});
