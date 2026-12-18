import { describe, expect, it } from 'vitest';
import { creditPosition, fetchStripeCredits, StripeClient, type CreditInvoice, type FetchLike, type StripeCreditGrant, type StripeCreditTransaction } from '../src/index.js';
import { KEY } from './fake-catalog.js';

const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const FEB = '2026-02-01T00:00:00Z';
const FINAL = '2026-02-01T01:00:00Z';
const invoice = (over: Partial<CreditInvoice> = {}): CreditInvoice => ({ id: 'in_1', currency: 'usd', status: 'paid', periodEnd: FEB, finalizedAt: FINAL, usagePrices: ['price_usage'], creditMinor: 0, ...over });
const grant = (id: string, value: number, over: Partial<StripeCreditGrant> = {}): StripeCreditGrant => ({
  id, amount: { type: 'monetary', monetary: { currency: 'usd', value } }, applicability_config: { scope: { price_type: 'metered' } }, category: 'paid',
  created: unix('2026-01-05T00:00:00Z'), customer: 'cus_a', effective_at: unix('2026-01-05T00:00:00Z'), expires_at: null, name: null, priority: 50, voided_at: null, ...over,
});
let n = 0;
const granted = (g: string, value: number, at = '2026-01-05T00:00:00Z'): StripeCreditTransaction => ({
  id: `cbtxn_${++n}`, created: unix(at), effective_at: unix(at), type: 'credit', credit_grant: g, credit: { amount: { type: 'monetary', monetary: { currency: 'usd', value } }, type: 'credits_granted' }, debit: null,
});
const debit = (g: string, value: number, type: string, at: string, inv?: string): StripeCreditTransaction => ({
  id: `cbtxn_${++n}`, created: unix(at), effective_at: unix(at), type: 'debit', credit_grant: g, credit: null,
  debit: { amount: { type: 'monetary', monetary: { currency: 'usd', value } }, type, ...(inv ? { credits_applied: { invoice: inv, invoice_line_item: 'il_usage' } } : {}) },
});

describe('creditPosition: what the grants held when the invoices were finalized', () => {
  it('adds up what the grants held before these invoices, less what earlier invoices, expiry and voids took', () => {
    const p = creditPosition([invoice({ creditMinor: 3000 })], [grant('cg_1', 10000), grant('cg_2', 2000, { name: 'Launch' })], [
      granted('cg_1', 10000), granted('cg_2', 2000),
      debit('cg_1', 6000, 'credits_applied', '2026-01-01T01:00:00Z', 'in_0'), // December's invoice
      debit('cg_2', 2000, 'credits_expired', '2026-01-20T00:00:00Z'),
      debit('cg_1', 3000, 'credits_applied', FINAL, 'in_1'), // this invoice: not taken off
    ]);
    expect(p).toEqual({ currency: 'usd', availableMinor: 4000, heldMinor: 0, grants: [{ id: 'cg_1', grantedMinor: 10000, leftMinor: 4000 }] });
  });

  it('keeps apart what Stripe\'s rules hold back: another currency, a later effective date, other prices', () => {
    const p = creditPosition([invoice()], [
      grant('cg_eur', 5000, { amount: { type: 'monetary', monetary: { currency: 'eur', value: 5000 } } }),
      grant('cg_late', 4000, { effective_at: unix('2026-02-10T00:00:00Z') }),
      grant('cg_other', 3000, { applicability_config: { scope: { prices: [{ id: 'price_other' }] } } }),
      grant('cg_ok', 1000, { applicability_config: { scope: { prices: [{ id: 'price_usage' }] } } }),
    ], [granted('cg_eur', 5000), granted('cg_late', 4000), granted('cg_other', 3000), granted('cg_ok', 1000)]);
    // The EUR grant is held too, and named with its own currency: 5000 of it is not 50.00 USD, so it is in no sum.
    expect(p).toMatchObject({ availableMinor: 1000, heldMinor: 7000, heldOtherCurrencies: ['EUR'] });
    expect((p as Exclude<typeof p, string>).grants.map((g) => [g.id, g.leftMinor, g.currency])).toEqual([['cg_eur', 5000, 'eur'], ['cg_late', 4000, undefined], ['cg_other', 3000, undefined], ['cg_ok', 1000, undefined]]);
    const rules = Object.fromEntries((p as Exclude<typeof p, string>).grants.map((g) => [g.id, g.rule]));
    expect(rules.cg_eur).toBe('it is in EUR and the invoice in USD');
    expect(rules.cg_late).toMatch(/^it takes effect on 2026-02-10, after the invoice's period ends \(2026-02-01\)/);
    expect(rules.cg_other).toBe('it is limited to price price_other, and the usage is billed on price_usage');
    expect(rules.cg_ok).toBeUndefined();
  });

  it('leaves out a grant made after the invoices were finalized, one that expired before the period ended, and one with nothing left', () => {
    const p = creditPosition([invoice()], [
      grant('cg_after', 5000, { created: unix('2026-02-03T00:00:00Z'), effective_at: unix('2026-01-01T00:00:00Z') }),
      grant('cg_expired', 4000, { expires_at: unix('2026-01-31T00:00:00Z') }),
      grant('cg_spent', 3000),
    ], [
      granted('cg_after', 5000, '2026-02-03T00:00:00Z'), granted('cg_expired', 4000), granted('cg_spent', 3000),
      debit('cg_spent', 3000, 'credits_applied', '2026-01-01T01:00:00Z', 'in_0'),
    ]);
    expect(p).toEqual({ currency: 'usd', availableMinor: 0, heldMinor: 0, grants: [] });
  });

  it('gives credit back to a grant when the invoice it was used on was voided', () => {
    const back: StripeCreditTransaction = { ...granted('cg_1', 2500, '2026-01-10T00:00:00Z'), credit: { amount: { type: 'monetary', monetary: { currency: 'usd', value: 2500 } }, type: 'credits_application_invoice_voided', credits_application_invoice_voided: { invoice: 'in_0' } } };
    const p = creditPosition([invoice()], [grant('cg_1', 10000)], [granted('cg_1', 10000), debit('cg_1', 2500, 'credits_applied', '2026-01-01T01:00:00Z', 'in_0'), back]);
    expect(p).toMatchObject({ availableMinor: 10000 });
  });

  it('reads each grant as it stood at finalization: what the ledger says afterwards changes nothing', () => {
    const during = [granted('cg_1', 10000), debit('cg_1', 3000, 'credits_applied', FINAL, 'in_1')];
    const later: StripeCreditTransaction[] = [
      debit('cg_1', 6000, 'credits_applied', '2026-03-01T01:00:00Z', 'in_feb'), // February's invoice
      debit('cg_1', 500, 'credits_expired', '2026-02-01T01:00:01Z'),            // one second after
      granted('cg_1', 2000, '2026-02-05T00:00:00Z'),                              // and credit given back later
    ];
    const want = { currency: 'usd', availableMinor: 10000, heldMinor: 0, grants: [{ id: 'cg_1', grantedMinor: 10000, leftMinor: 10000 }] };
    expect(creditPosition([invoice({ creditMinor: 3000 })], [grant('cg_1', 10000)], during)).toEqual(want);
    for (const t of later) expect(creditPosition([invoice({ creditMinor: 3000 })], [grant('cg_1', 10000)], [...during, t]), t.debit?.type ?? 'credit').toEqual(want);
    // With two invoices, finalization is the later one's: what happened between the two counts.
    const second = invoice({ id: 'in_2', finalizedAt: '2026-02-01T03:00:00Z' });
    expect(creditPosition([invoice({ creditMinor: 3000 }), second], [grant('cg_1', 10000)], [...during, debit('cg_1', 500, 'credits_expired', '2026-02-01T02:00:00Z')])).toMatchObject({ availableMinor: 9500 });
  });

  it('a grant applies from its effective date to just before its expiry, both against the end of the invoice\'s period', () => {
    const at = (over: Partial<StripeCreditGrant>) => creditPosition([invoice()], [grant('cg_1', 5000, over)], [granted('cg_1', 5000)]);
    const end = unix(FEB);
    // Expiring exactly when the period ends: Stripe does not use it, and it is lost, not held back.
    expect(at({ expires_at: end })).toEqual({ currency: 'usd', availableMinor: 0, heldMinor: 0, grants: [] });
    expect(at({ expires_at: end + 1 })).toMatchObject({ availableMinor: 5000, heldMinor: 0 });
    // Taking effect exactly when the period ends: Stripe uses it. A second later it is held for the next invoice.
    expect(at({ effective_at: end })).toMatchObject({ availableMinor: 5000, heldMinor: 0 });
    expect(at({ effective_at: end + 1 })).toMatchObject({ availableMinor: 0, heldMinor: 5000 });
  });

  it('a void invoice is not one of the period\'s: neither its credit nor its currency, period or prices count', () => {
    const dead = invoice({ id: 'in_void', status: 'void', currency: 'eur', periodEnd: '2026-01-15T00:00:00Z', finalizedAt: '2026-01-15T01:00:00Z', usagePrices: ['price_old'], creditMinor: 2500 });
    const back: StripeCreditTransaction = {
      ...granted('cg_1', 2500, '2026-01-16T00:00:00Z'),
      credit: { amount: { type: 'monetary', monetary: { currency: 'usd', value: 2500 } }, type: 'credits_application_invoice_voided', credits_application_invoice_voided: { invoice: 'in_void' } },
    };
    const ledger = [granted('cg_1', 10000), debit('cg_1', 2500, 'credits_applied', '2026-01-15T01:00:00Z', 'in_void'), back, debit('cg_1', 3000, 'credits_applied', FINAL, 'in_1')];
    const onlyUsagePrice = grant('cg_1', 10000, { applicability_config: { scope: { prices: [{ id: 'price_usage' }] } } });
    expect(creditPosition([dead, invoice({ creditMinor: 3000 })], [onlyUsagePrice], ledger)).toMatchObject({ currency: 'usd', availableMinor: 10000, heldMinor: 0 });
    // With nothing but void invoices there is nothing to compare with.
    expect(creditPosition([dead], [grant('cg_1', 10000)], ledger)).toBe('no invoice of the period to compare with');
  });

  it('invoices in two currencies are not compared: their credit cannot be added up', () => {
    const two = [invoice({ creditMinor: 1000 }), invoice({ id: 'in_eur', currency: 'eur', creditMinor: 700 })];
    const ledger = [granted('cg_1', 5000), debit('cg_1', 1000, 'credits_applied', FINAL, 'in_1'), granted('cg_2', 5000), debit('cg_2', 700, 'credits_applied', FINAL, 'in_eur')];
    const grants = [grant('cg_1', 5000), grant('cg_2', 5000, { amount: { type: 'monetary', monetary: { currency: 'eur', value: 5000 } } })];
    expect(creditPosition(two, grants, ledger)).toBe('the invoices are in more than one currency');
    expect(creditPosition([...two].reverse(), grants, ledger)).toBe('the invoices are in more than one currency');
  });

  // The four cases below are shaped like Stripe's answers in test mode on 2026-12-15 (scripts/verify/stripe-credit-grants.mjs).
  it('reads a grant not yet in effect at finalization from the grant itself: Stripe writes its first ledger entry when it takes effect', () => {
    const pending = grant('cg_pending', 3000, { effective_at: unix('2026-02-10T00:00:00Z') });
    const voided = grant('cg_voided', 3000, { effective_at: unix('2026-02-10T00:00:00Z'), voided_at: unix('2026-01-21T00:00:00Z') });
    // Read before the grant takes effect: its ledger is empty.
    const before = creditPosition([invoice()], [pending, voided], []);
    expect(before).toMatchObject({ availableMinor: 0, heldMinor: 3000 });
    expect((before as Exclude<typeof before, string>).grants).toEqual([{ id: 'cg_pending', grantedMinor: 3000, leftMinor: 3000, rule: expect.stringMatching(/^it takes effect on 2026-02-10, after the invoice's period ends \(2026-02-01\)/) }]);
    // Read after: the entry exists, dated after the invoice was finalized, and March's invoice has used the grant.
    const after = creditPosition([invoice()], [pending, voided], [granted('cg_pending', 3000, '2026-02-10T00:00:00Z'), debit('cg_pending', 3000, 'credits_applied', '2026-03-01T01:00:00Z', 'in_2')]);
    expect(after).toEqual(before);
    // The customer's other grant is still compared.
    const both = creditPosition([invoice({ creditMinor: 1000 })], [grant('cg_1', 1000), pending], [granted('cg_1', 1000), debit('cg_1', 1000, 'credits_applied', FINAL, 'in_1')]);
    expect(both).toMatchObject({ availableMinor: 1000, heldMinor: 3000 });
  });

  it('holds back a grant that takes effect after the period ends and before the invoice is finalized', () => {
    // Stripe compares effective_at with the invoice's period end: it did not use this grant.
    const p = creditPosition([invoice()], [grant('cg_draft_hour', 3000, { effective_at: unix('2026-02-01T00:30:00Z') })], [granted('cg_draft_hour', 3000, '2026-02-01T00:30:00Z')]);
    expect(p).toMatchObject({ availableMinor: 0, heldMinor: 3000 });
  });

  it('counts a grant that expires after the period ends, though it has expired when the invoice is finalized', () => {
    // Stripe compares expires_at with the invoice's period end too: it used this grant.
    const p = creditPosition([invoice({ creditMinor: 3000 })], [grant('cg_1', 3000, { expires_at: unix('2026-02-01T00:30:00Z') })], [granted('cg_1', 3000), debit('cg_1', 3000, 'credits_applied', FINAL, 'in_1')]);
    expect(p).toMatchObject({ availableMinor: 3000, heldMinor: 0 });
  });

  it('leaves out a voided grant and one expired by hand: Stripe writes a ledger entry for each (and none when a grant expires by its date)', () => {
    const p = creditPosition([invoice()], [
      grant('cg_voided', 3000, { voided_at: unix('2026-01-21T00:00:00Z') }),
      grant('cg_expired_by_hand', 3000, { expires_at: unix('2026-01-21T00:00:00Z') }),
      grant('cg_expired_by_date', 3000, { expires_at: unix('2026-01-20T00:00:00Z') }),
    ], [
      granted('cg_voided', 3000), debit('cg_voided', 3000, 'credits_voided', '2026-01-21T00:00:00Z'),
      granted('cg_expired_by_hand', 3000), debit('cg_expired_by_hand', 3000, 'credits_expired', '2026-01-21T00:00:00Z'),
      granted('cg_expired_by_date', 3000),
    ]);
    expect(p).toEqual({ currency: 'usd', availableMinor: 0, heldMinor: 0, grants: [] });
  });

  it('compares nothing where its own reading does not hold, and says why', () => {
    // The ledger and the invoice disagree on what the invoice used: the unit or the invoice field is not what was assumed.
    expect(creditPosition([invoice({ creditMinor: 30 })], [grant('cg_1', 10000)], [granted('cg_1', 10000), debit('cg_1', 3000, 'credits_applied', FINAL, 'in_1')]))
      .toBe('the grants\' ledger shows 3000 applied to the period\'s invoices and the invoices show 30 (minor units): Kirbege\'s reading of one of them is off, so nothing is compared');
    expect(creditPosition([invoice({ status: 'draft', finalizedAt: undefined as never })], [grant('cg_1', 100)], [granted('cg_1', 100)])).toMatch(/not finalized yet/);
    expect(creditPosition([invoice(), invoice({ id: 'in_2', periodEnd: '2026-01-15T00:00:00Z' })], [grant('cg_1', 100)], [granted('cg_1', 100)])).toMatch(/different periods/);
    expect(creditPosition([invoice()], [grant('cg_1', 100)], [])).toBe('grant cg_1 has no ledger entry up to the invoices\' finalization');
    expect(creditPosition([invoice({ usagePrices: ['price_usage', 'price_b'] })], [grant('cg_1', 100, { applicability_config: { scope: { prices: [{ id: 'price_b' }] } } })], [granted('cg_1', 100)])).toMatch(/limited to some of the prices/);
    expect(creditPosition([invoice()], [grant('cg_1', 100, { amount: { type: 'monetary', monetary: null } })], [granted('cg_1', 100)])).toBe('grant cg_1 is not a whole monetary amount');
  });
});

describe('creditPosition: data that is not what the reader expects is refused, never worked around', () => {
  const g = grant('cg_1', 5000);
  const given = granted('cg_1', 5000);
  const amount = (value: unknown) => ({ type: 'monetary', monetary: { currency: 'usd', value: value as number } });
  const spent = (value: unknown, inv: string): StripeCreditTransaction => ({ ...debit('cg_1', 0, 'credits_applied', FINAL, inv), id: 'cbtxn_bad', debit: { amount: amount(value), type: 'credits_applied', credits_applied: { invoice: inv } } });
  const priced = (prices: string[]) => grant('cg_1', 5000, { applicability_config: { scope: { prices: prices.map((id) => ({ id })) } } });

  it.each<[string, CreditInvoice[], StripeCreditGrant[], StripeCreditTransaction[], string | RegExp]>([
    ['a draft beside a finalized invoice', [invoice(), invoice({ id: 'in_2', status: 'draft', finalizedAt: undefined as never })], [g], [given], /^an invoice is not finalized yet/],
    ['an invoice with no finalization time', [invoice(), invoice({ id: 'in_2', finalizedAt: undefined as never })], [g], [given], /^an invoice is not finalized yet/],
    ['a finalization time that is not one', [invoice({ finalizedAt: 'soon' })], [g], [given], 'an invoice has a time that cannot be read'],
    ['a period end that is not a time', [invoice({ periodEnd: 'soon' })], [g], [given], 'an invoice has a time that cannot be read'],
    ['credit used on this invoice, in fractions', [invoice()], [g], [given, spent(10.5, 'in_1')], 'a ledger entry (cbtxn_bad) has no whole monetary amount'],
    ['credit used on this invoice, as text', [invoice()], [g], [given, spent('1000', 'in_1')], 'a ledger entry (cbtxn_bad) has no whole monetary amount'],
    ['credit used on an earlier invoice, in fractions', [invoice()], [g], [given, spent(10.5, 'in_0')], 'a ledger entry (cbtxn_bad) has no whole monetary amount'],
    ['credit used on an earlier invoice, with no amount', [invoice()], [g], [given, { ...spent(1, 'in_0'), debit: { amount: { type: 'custom', monetary: null }, type: 'credits_applied', credits_applied: { invoice: 'in_0' } } }], 'a ledger entry (cbtxn_bad) has no whole monetary amount'],
    ['an entry of no known type', [invoice()], [g], [given, { ...granted('cg_1', 100), id: 'cbtxn_bad', type: null }], 'a ledger entry (cbtxn_bad) is neither a credit nor a debit'],
    ['a grant for some prices, on lines that name none', [invoice({ usagePrices: [] })], [priced(['price_usage'])], [given], "grant cg_1 is limited to some prices, and the invoices' usage lines name no price"],
    ['sums past what can be read exactly', [invoice()], [grant('cg_1', Number.MAX_SAFE_INTEGER), grant('cg_2', 1)], [granted('cg_1', Number.MAX_SAFE_INTEGER), granted('cg_2', 1)], 'the grants add up to more than can be read exactly'],
  ])('%s', (_name, invoices, grants, ledger, reason) => {
    const p = creditPosition(invoices, grants, ledger);
    expect(typeof p).toBe('string');
    if (typeof reason === 'string') expect(p).toBe(reason); else expect(p).toMatch(reason);
  });

  it('a grant limited to several prices is named with them, and counts when it covers every price billed', () => {
    expect(creditPosition([invoice()], [priced(['price_b', 'price_c'])], [given])).toMatchObject({ availableMinor: 0, heldMinor: 5000, grants: [{ rule: 'it is limited to prices price_b, price_c, and the usage is billed on price_usage' }] });
    expect(creditPosition([invoice({ usagePrices: ['price_usage', 'price_b'] })], [priced(['price_b', 'price_usage'])], [given])).toMatchObject({ availableMinor: 5000, heldMinor: 0 });
  });
});

describe('fetchStripeCredits: two lists per customer, GET only', () => {
  const fake = (grants: Record<string, StripeCreditGrant[]>, ledger: Record<string, StripeCreditTransaction[]>, fail?: number) => {
    const calls: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      calls.push(`${init.method} ${u.pathname}?${u.searchParams.toString()}`);
      if (fail) return { status: fail, text: async () => JSON.stringify({ error: { message: 'The provided key does not have the required permissions for this endpoint.', type: 'invalid_request_error' } }) } as never;
      const customer = u.searchParams.get('customer') ?? '';
      const all = u.pathname === '/v1/billing/credit_grants' ? grants[customer] ?? [] : u.pathname === '/v1/billing/credit_balance_transactions' ? ledger[customer] ?? [] : null;
      if (!all) return { status: 404, text: async () => JSON.stringify({ error: { message: 'not found' } }) } as never;
      const after = u.searchParams.get('starting_after');
      const from = after ? all.findIndex((x) => x.id === after) + 1 : 0;
      const page = all.slice(from, from + 3); // three per page, to exercise paging
      return { status: 200, text: async () => JSON.stringify({ data: page, has_more: from + 3 < all.length }) } as never;
    };
    return { calls, client: new StripeClient(KEY, { fetch }) };
  };

  it('reads the ledger only for customers with grants, pages through both lists, and sends nothing but GET', async () => {
    const f = fake({ cus_a: [grant('cg_1', 5000), grant('cg_2', 1000), grant('cg_3', 500), grant('cg_4', 70)] }, { cus_a: [granted('cg_1', 5000), granted('cg_2', 1000), granted('cg_3', 500), granted('cg_4', 70)] });
    const r = await fetchStripeCredits(f.client, { cus_a: [invoice()], cus_b: [invoice({ id: 'in_b' })] });
    expect(r.positions).toEqual({ cus_a: expect.objectContaining({ availableMinor: 6570, heldMinor: 0 }) });
    expect(r.notChecked).toEqual([]);
    expect(f.calls.every((c) => c.startsWith('GET '))).toBe(true);
    expect(f.calls.filter((c) => c.includes('/credit_grants?')).length).toBe(3); // cus_a in two pages, cus_b in one
    expect(f.calls.filter((c) => c.includes('/credit_balance_transactions?')).length).toBe(2); // cus_a only, two pages
    expect(f.calls.some((c) => c.includes('credit_balance_transactions') && c.includes('customer=cus_b'))).toBe(false);
  });

  it('says a customer is not compared, with the reason, and goes on with the others', async () => {
    const f = fake({ cus_a: [grant('cg_1', 5000)], cus_b: [grant('cg_9', 700)] }, { cus_a: [], cus_b: [granted('cg_9', 700)] });
    const r = await fetchStripeCredits(f.client, { cus_a: [invoice()], cus_b: [invoice({ id: 'in_b' })] });
    expect(r.notChecked).toEqual(['Credit grants for cus_a: grant cg_1 has no ledger entry up to the invoices\' finalization.']);
    expect(Object.keys(r.positions)).toEqual(['cus_b']);
  });

  it('compares nothing when Stripe refuses the read, and says the key needs access', async () => {
    const f = fake({}, {}, 403);
    const r = await fetchStripeCredits(f.client, { cus_a: [invoice()], cus_b: [invoice({ id: 'in_b' })] });
    expect(r.positions).toEqual({});
    expect(r.warnings).toEqual([]);
    expect(r.notChecked).toHaveLength(1);
    expect(r.notChecked[0]).toMatch(/^Stripe credit grants could not be read \(.*\): credit on invoices is not compared with the grants\. A restricted key needs read access to billing credits\.$/);
    expect(f.calls).toHaveLength(1); // it stops at the first refusal
  });
});
