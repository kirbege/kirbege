/** Ledger column suggestions: a number column named like money is named, never picked. */
import { describe, expect, it } from 'vitest';
import { suggestLedgerColumns } from '../src/ledger-suggest.js';

describe('a number column named like money', () => {
  it('is never suggested as the quantity, but is named in a note', () => {
    const rows = [{ user: 'a', amount: '5', when: '2026-11-03T10:00:00Z' }, { user: 'b', amount: '7', when: '2026-11-04T10:00:00Z' }];
    const s = suggestLedgerColumns(['user', 'amount', 'when'], rows);
    expect(s.columns.quantity).toBeUndefined();
    expect(s.notes).toContain('amount holds numbers but is named like money, so not suggested as the quantity. If it counts usage (units, not money), set quantity: amount.');
  });

  it('says nothing when a quantity was found', () => {
    const rows = [{ user: 'a', tokens: '5', amount: '0.10' }];
    const s = suggestLedgerColumns(['user', 'tokens', 'amount'], rows);
    expect(s.columns.quantity).toBe('tokens');
    expect(s.notes.join(' ')).not.toContain('named like money');
  });
});
