import { describe, expect, it } from 'vitest';
import { formatPairing, pairCustomers, pairingCsv, type ProviderCustomer } from '../src/index.js';

const stripe: ProviderCustomer[] = [
  { id: 'cus_A', fields: { email: ['a@x.test'], name: ['Acme'], 'metadata.account_id': ['acme'] } },
  { id: 'cus_B', fields: { email: ['b@x.test'], name: ['Bolt'], 'metadata.account_id': ['bolt'] } },
  { id: 'cus_C', fields: { name: ['Cove'], 'metadata.account_id': ['cove'] } },
  { id: 'cus_D', fields: { name: ['Acme'] } }, // same name as cus_A, no account id
];
const metronome: ProviderCustomer[] = [
  { id: 'm-1', fields: { ingest_alias: ['acme', 'acme-legacy'], name: ['Acme'], external_id: ['ext-1'] } },
  { id: 'm-2', fields: { ingest_alias: ['bolt'], name: ['Bolt'] } },
  { id: 'm-9', fields: { ingest_alias: ['newco'], name: ['New Co'] } },
];

describe('pairing customers between providers', () => {
  it('finds the field pair with the most one-to-one matches and maps in your IDs', () => {
    const p = pairCustomers(stripe, metronome);
    expect(p.best).toMatchObject({ fromField: 'metadata.account_id', toField: 'ingest_alias', matched: 2 });
    expect(p.pairs).toEqual([{ customer: 'acme', from: 'cus_A', to: 'm-1' }, { customer: 'bolt', from: 'cus_B', to: 'm-2' }]);
    expect(p.unpairedFrom).toEqual(['cus_C', 'cus_D']);
    expect(p.unpairedTo).toEqual(['m-9']);
    expect(pairingCsv(p)).toBe('customer,from,to\nacme,cus_A,m-1\nbolt,cus_B,m-2\n');
    expect(pairingCsv(p, { includeUnpaired: true })).toBe('customer,from,to\nacme,cus_A,m-1\nbolt,cus_B,m-2\ncus_C,cus_C,\ncus_D,cus_D,\nm-9,,m-9\n');
  });

  it('says why customers were left unpaired, in counts and field names only', () => {
    const p = pairCustomers(stripe, metronome);
    // cus_C has an account id nobody on the other side has; cus_D has none. m-9's alias is on no Stripe customer.
    expect(p.unpairedWhy).toEqual({ from: { noValue: 1, noMatch: 1, shared: 0 }, to: { noValue: 0, noMatch: 1, shared: 0 } });
    const text = formatPairing(p, 'Stripe', 'Metronome');
    expect(text).toContain('  2 only on Stripe: cus_C, cus_D\n      why: 1 has a metadata.account_id that no Metronome customer has as ingest_alias; 1 has no metadata.account_id\n');
    expect(text).toContain('  1 only on Metronome: m-9\n      why: 1 has an ingest_alias that no Stripe customer has as metadata.account_id\n');
    expect(text).not.toMatch(/cove|newco/);
    // A value two customers share is never paired, and both are counted as such.
    const twins = pairCustomers([...stripe, { id: 'cus_E', fields: { 'metadata.account_id': ['bolt'] } }], metronome);
    expect(twins.unpairedFrom).toEqual(['cus_B', 'cus_C', 'cus_D', 'cus_E']);
    expect(twins.unpairedWhy!.from).toEqual({ noValue: 1, noMatch: 1, shared: 2 });
    expect(formatPairing(twins, 'Stripe', 'Metronome')).toContain('2 have a metadata.account_id that several customers share, so which one is meant cannot be told');
    expect(pairCustomers([{ id: 'x', fields: {} }], [{ id: 'y', fields: {} }]).unpairedWhy).toBeUndefined();
  });

  it('never pairs by name unless asked, and never pairs an ambiguous value', () => {
    expect(pairCustomers(stripe, metronome).candidates.some((c) => c.fromField === 'name')).toBe(false);
    const byName = pairCustomers(stripe, metronome, { fromField: 'name', toField: 'name' });
    expect(byName.best).toMatchObject({ matched: 1, ambiguous: 1 }); // "Acme" is on two Stripe customers
    expect(byName.pairs).toEqual([{ customer: 'Bolt', from: 'cus_B', to: 'm-2' }]);
  });

  it('pairs a Stripe ID kept on the new side, and says when nothing matches', () => {
    const p = pairCustomers(stripe, [{ id: 'm-1', fields: { external_id: ['cus_A'] } }]);
    expect(p.best).toMatchObject({ fromField: 'id', toField: 'external_id' });
    expect(p.pairs).toEqual([{ customer: 'cus_A', from: 'cus_A', to: 'm-1' }]);
    const none = pairCustomers(stripe, [{ id: 'zzz', fields: {} }]);
    expect(none.best).toBeNull();
    expect(formatPairing(none, 'Stripe', 'Metronome')).toMatch(/No field on Stripe's customers/);
  });

  it('prints field names and counts, never emails or names', () => {
    const text = formatPairing(pairCustomers(stripe, metronome), 'Stripe', 'Metronome');
    expect(text).toContain('→ Stripe metadata.account_id = Metronome ingest_alias: 2 matched');
    expect(text).toContain('! Paired 2 customers through');
    expect(text).not.toMatch(/a@x\.test|Acme|Bolt/);
  });
});
