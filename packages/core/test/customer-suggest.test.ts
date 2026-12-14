import { describe, expect, it } from 'vitest';
import { formatCustomerSuggestion, suggestCustomerMapping } from '../src/index.js';

describe('suggestCustomerMapping', () => {
  const stripe = [
    { id: 'cus_A', fields: { email: ['a@x.test'], 'metadata.account_id': ['acct_1'], name: ['Acme'] } },
    { id: 'cus_B', fields: { email: ['b@x.test'], 'metadata.account_id': ['acct_2'] } },
    { id: 'cus_C', fields: { 'metadata.account_id': ['acct_3'] } },
    { id: 'cus_C2', fields: { 'metadata.account_id': ['acct_3'] } }, // a duplicate customer
  ];

  it('picks the field with the most unambiguous matches, maps only those, and lists the rest', () => {
    const s = suggestCustomerMapping(['acct_1', 'acct_2', 'acct_3', 'ACCT_4', 'acct_9'], [...stripe, { id: 'cus_D', fields: { 'metadata.account_id': ['acct_4'] } }]);
    expect(s.best).toMatchObject({ field: 'metadata.account_id', matched: 3, caseOnly: 1, ambiguous: ['acct_3'] });
    expect(s.map).toEqual([['acct_1', 'cus_A'], ['acct_2', 'cus_B']]);
    expect(s.unmatched).toEqual(['ACCT_4', 'acct_3', 'acct_9']);
    const text = formatCustomerSuggestion(s, 'Stripe');
    expect(text).toContain('  metadata.account_id          3 of 5, 1 ambiguous (1 more differ only in case: not used)');
    expect(text).not.toContain('a@x.test'); // field values never printed
  });

  it('prefers a field Kirbege maps through by itself on a tie, and says when nothing matches', () => {
    const m = suggestCustomerMapping(['mt-acme'], [{ id: 'uuid-1', fields: { external_id: ['mt-acme'], ingest_alias: ['mt-acme'] } }]);
    expect(m.best!.field).toBe('ingest_alias');
    expect(suggestCustomerMapping(['cus_A'], stripe).best!.field).toBe('id');
    const none = suggestCustomerMapping(['x'], stripe);
    expect(none.best).toBeNull();
    expect(formatCustomerSuggestion(none, 'Stripe')).toContain('1 customer in the ledger, 4 in Stripe.');
  });
});
