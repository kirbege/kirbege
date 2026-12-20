/** The customer-keyed CSV files: an ID with a comma, a quote or a line break is read back as it was written. */
import { describe, expect, it } from 'vitest';
import { formatCustomerCsv, pairingCsv, parseCustomerCsv, parseCustomerMap, parseMigrationMap } from '../src/index.js';

const AWKWARD = ['Acme, Inc', 'say "hi"', '"quoted"', 'two\nlines', 'cr\rreturn', '=1+1', "O'Neil", 'plain'];

describe('customer CSV files', () => {
  it('reads back every ID that it writes', () => {
    const rows = AWKWARD.map((id, i) => [id, `cus_${i}`]);
    expect(parseCustomerCsv(formatCustomerCsv(['customer', 'stripe_customer_id'], rows), 'm')).toEqual({ header: ['customer', 'stripe_customer_id'], rows });
    const map = parseCustomerMap(formatCustomerCsv(['customer', 'stripe_customer_id'], rows), 'm');
    expect([...map.toProvider]).toEqual(rows);
  });

  it('reads a customer with no provider ID as mapped to nothing, and still refuses a row with no ID of yours', () => {
    // As a database export of the pairs writes an account that was never set up for billing.
    const map = parseCustomerMap('account_id,stripe_customer_id,name\nacct_1,cus_1,One\nacct_2,,Two\nacct_2,,Two\n', 'map.csv');
    expect([...map.toProvider]).toEqual([['acct_1', 'cus_1']]);
    expect(map.withoutProvider).toEqual(['acct_2']);
    expect(map.names?.get('acct_2')).toBe('Two');
    expect(parseCustomerMap('account_id,stripe_customer_id\nacct_1,cus_1\n', 'm').withoutProvider).toBeUndefined();
    expect(() => parseCustomerMap('account_id,stripe_customer_id\n,cus_1\n', 'map.csv')).toThrow('map.csv: row 1 has no account_id');
    expect(() => parseCustomerMap('account_id,stripe_customer_id\nacct_1,cus_1\nacct_1,\n', 'map.csv')).toThrow('map.csv: acct_1 is mapped to cus_1 on one row and to nothing on another');
  });

  it('reads your ID under the names a usage export has for it, and a bare id only when no column has one of them', () => {
    for (const mine of ['customer_id', 'org_id', 'team_id', 'tenant_id', 'workspace_id']) {
      expect([...parseCustomerMap(`${mine},stripe_customer_id\na_1,cus_1\n`, 'm').toProvider], mine).toEqual([['a_1', 'cus_1']]);
    }
    // An accounts table exported as it is: id, name, the provider's ID, and a column the map does not read.
    const map = parseCustomerMap('id,name,stripe_customer_id,plan\nacct_1,One,cus_1,payg\nacct_2,Two,,payg\n', 'accounts.csv');
    expect([...map.toProvider]).toEqual([['acct_1', 'cus_1']]);
    expect(map.withoutProvider).toEqual(['acct_2']);
    expect(map.names?.get('acct_1')).toBe('One');
    // A column named as yours wins over a bare id, wherever it stands: there the id is the row's own number.
    expect([...parseCustomerMap('id,account_id,stripe_customer_id\n1,acct_1,cus_1\n', 'm').toProvider]).toEqual([['acct_1', 'cus_1']]);
    // A bare id is never the provider's: which of two IDs is whose cannot be read from that header.
    expect(() => parseCustomerMap('account_id,id\nacct_1,cus_1\n', 'map.csv')).toThrow("map.csv: needs a header with your ID (one of customer, app_customer, app_customer_id, customer_id, account_id, user_id, workspace_id, org_id, team_id, tenant, tenant_id, or id) and the provider's (one of provider_customer, provider_customer_id, stripe_customer_id, stripe_customer, metronome_customer_id, metronome_customer, provider_id). Its header is: account_id, id");
  });

  it('refuses a comma outside quotes: it used to map "Acme" to the provider customer "Inc"', () => {
    expect(() => parseCustomerMap('customer,stripe_customer_id\nbeta,cus_2\nAcme, Inc,cus_1\n', 'map.csv')).toThrow('map.csv: row 2 has 3 cells where the header has 2: a value with a comma in it needs quotes ("Acme, Inc")');
    expect(() => parseMigrationMap('customer,from,to\nAcme, Inc,cus_1,m_1\n', 'map.csv')).toThrow(/row 1 has 4 cells where the header has 3/);
    expect([...parseCustomerMap('customer,stripe_customer_id\n"Acme, Inc",cus_1\n', 'm').toProvider]).toEqual([['Acme, Inc', 'cus_1']]);
  });

  it('reads what it read before: blank lines, CRLF, a byte-order mark, quoted cells, spaces and trailing commas', () => {
    expect(parseCustomerCsv('﻿customer , "to"\r\n\r\n"a" , cus_1\r\nb,cus_2,,\r\n6" pipe,cus_3', 'm')).toEqual({ header: ['customer', 'to'], rows: [['a', 'cus_1'], ['b', 'cus_2', '', ''], ['6" pipe', 'cus_3']] });
    expect(parseCustomerCsv('', 'm')).toEqual({ header: [], rows: [] });
  });

  it('refuses quoting that would move cells, and names the row', () => {
    expect(() => parseCustomerCsv('customer,to\na,b\n"Acme,cus_1\n', 'm')).toThrow('m: row 2 opens a quote that is never closed');
    expect(() => parseCustomerCsv('customer,to\n"Acme,cus_1\n"Bolt",cus_2\n', 'm')).toThrow(/m: row 1 has text after a closing quote/);
    expect(() => parseCustomerCsv('"customer" x,to\n', 'm')).toThrow(/m: the header has text after a closing quote/);
  });

  it('the pairing of two providers goes through the same file', () => {
    const pairs = AWKWARD.map((id, i) => ({ customer: id, from: `cus_${i}`, to: `m_${i}` }));
    const csv = pairingCsv({ fromCustomers: 0, toCustomers: 0, candidates: [], best: null, pairs, unpairedFrom: ['cus, x'], unpairedTo: [] }, { includeUnpaired: true });
    expect(parseMigrationMap(csv, 'm').customers).toEqual([...AWKWARD, 'cus, x']);
  });
});
