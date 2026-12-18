/**
 * Layer 4, the checks that read an invoice as a whole (checkInvoiceTerms in engine/invoices.ts), called directly:
 * agreed discounts, prepaid credit from a file and from the provider's own records, credit notes, and commitments
 * whose term ends in the period. Each finding is stated in full, and each limit is tried on both sides.
 */
import { describe, expect, it } from 'vitest';
import { createContext, type Draft } from '../src/engine/context.js';
import { checkInvoiceTerms } from '../src/engine/invoices.js';
import type { AssuranceInput, CreditBalance, NormalizedInvoice, NormalizedInvoiceLine } from '../src/assurance.js';

const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const plan = { name: 'pu', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const line = (kind: NormalizedInvoiceLine['kind'], amountMinor: number, over: Partial<NormalizedInvoiceLine> = {}): NormalizedInvoiceLine => ({ id: kind, kind, amountMinor, ...over });
const inv = (over: Partial<NormalizedInvoice>): NormalizedInvoice => ({ id: 'in_1', customer: 'a', period, currency: 'usd', status: 'paid', lines: [line('usage', 1000)], totalMinor: 1000, source: 'test', ...over });

/** Runs the checks on these invoices; `a` is always a customer, as are the others named. */
function terms(invoices: NormalizedInvoice[], over: Partial<AssuranceInput>, customers = [...new Set(['a', ...invoices.map((i) => i.customer)])]) {
  const ctx = createContext({ period, plan, aggregation: 'sum', usage: [], detectedAt: '2026-02-05T00:00:00Z', ...over });
  const invoicesFor = new Map<string, NormalizedInvoice[]>();
  for (const i of invoices) invoicesFor.set(i.customer, [...(invoicesFor.get(i.customer) ?? []), i]);
  checkInvoiceTerms(ctx, customers, invoicesFor);
  return { drafts: ctx.drafts as Draft[], notes: ctx.notChecked };
}
const NOTHING = 'Discounts, credits, proration and tax on invoices are not compared with the plan.';
const eur = (over: Partial<NormalizedInvoice> = {}) => inv({ id: 'in_eur', currency: 'eur', lines: [line('usage', 9000), line('credit', -700), line('discount', -700)], creditNotesMinor: 900, ...over });
const inTokens = [inv({ id: 'in_0' }), inv({ lines: [line('usage', 0, { amountUnit: 'tokens' })] })];

describe('agreed discounts', () => {
  const agreed = { customerTerms: { a: { discountPercent: '10' } } };

  it('is taken on usage, the base fee and the minimum, and the evidence shows each invoice', () => {
    const { drafts } = terms([inv({ lines: [line('usage', 1000), line('base_fee', 500), line('minimum', 300), line('tax', 99), line('discount', -80)] }), inv({ id: 'in_2', lines: [line('usage', 200)] })], agreed);
    expect(drafts.map((d) => [d.title, d.evidence.slice(1)])).toEqual([["The invoices discount 0.80; a's agreed 10% of 20.00 is 2.00: more was billed than agreed", [
      { kind: 'invoice', ref: 'in_1', detail: 'charges 18.00, discount 0.80' }, { kind: 'invoice', ref: 'in_2', detail: 'charges 2.00, discount 0.00' }]]]);
  });

  it('is not checked for a customer with no invoice in the currency, or charged in a unit that is not money', () => {
    for (const invoices of [[], [eur()], inTokens]) expect(terms(invoices, agreed)).toEqual({ drafts: [], notes: [NOTHING] });
    // Another currency beside this one is left out of the sums, not added in.
    expect(terms([inv({ lines: [line('usage', 1000), line('discount', -100)] }), eur()], agreed).drafts.filter((d) => d.key === 'discount')).toEqual([]);
    // A unit on a line that is not usage changes nothing.
    expect(terms([inv({ lines: [line('usage', 1000), line('other', 5, { amountUnit: 'tokens' })] })], agreed).drafts).toHaveLength(1);
  });
});

describe('prepaid credit from a balance file', () => {
  const credit = (amountMinor: number) => [line('usage', 1000), line('credit', amountMinor)];
  const checked = (n: number) => expect.stringMatching(new RegExp(`^Prepaid credit is checked against the balance at the start of the period for ${n} customers?, on usage charges only`));
  const at = (b: CreditBalance, applied: number) => terms([inv({ lines: credit(-applied) })], { creditBalances: { a: b } });

  it('a balance that expires as the period starts is nothing; as it ends, it is all there; in between, it is not checked', () => {
    const starts = at({ balance: '3', expiresAt: period.start }, 300);
    expect([starts.drafts.map((d) => [d.cause, d.expected]), starts.notes[0]]).toEqual([[['credit_overapplied', '0']], checked(1)]);
    for (const expiresAt of [period.end, '2026-06-01T00:00:00Z']) expect([expiresAt, at({ balance: '3', expiresAt }, 300).drafts, at({ balance: '3', expiresAt }, 300).notes[0]]).toEqual([expiresAt, [], checked(1)]);
    const inside = at({ balance: '3', expiresAt: '2026-01-15T00:00:00Z' }, 0);
    expect([inside.drafts, inside.notes]).toEqual([[], ['Prepaid credit for a: it expires inside the period, so how much the invoice could use is not checked.', NOTHING]]);
    expect(at({ balance: '3', expiresAt: '2025-12-01T00:00:00Z' }, 0).notes[0]).toEqual(checked(1));
  });

  it('is not checked without an invoice in the currency, or where usage is charged in a unit that is not money', () => {
    for (const invoices of [[], [eur()], inTokens]) expect(terms(invoices, { creditBalances: { a: { balance: '3' } } })).toEqual({ drafts: expect.not.arrayContaining([expect.objectContaining({ key: 'credit' })]), notes: [NOTHING] });
    expect(terms([inv({ lines: credit(-300) }), eur()], { creditBalances: { a: { balance: '3' } } }).drafts.filter((d) => d.key === 'credit')).toEqual([]);
  });
});

describe("prepaid credit read from the provider's records", () => {
  const source = 'Stripe credit grants';
  const grants = [{ ref: 'credgr_1', detail: '50.00 USD, granted 2026-01-02' }];
  const at = (b: Partial<CreditBalance>, lines: NormalizedInvoiceLine[], over: Partial<AssuranceInput> = {}) =>
    terms([inv({ lines })], { creditBalances: { a: { balance: '0', asOfInvoices: true, ...b } }, creditBalancesSource: source, ...over });
  const used = (amountMinor: number) => [line('usage', 1000), line('base_fee', 5000), { ...line('discount', -200), discountOn: 'usage' as const }, line('credit', -amountMinor)];
  const note = (n: string, from = source) => `Prepaid credit is checked for ${n} against ${from}, as of the invoices' finalization and on usage charges only: it shows usage billed while credit was there to use, and nothing about whether a grant's amount is the one you agreed.`;
  // 10.00 of usage less the 2.00 discount: credit can cover 8.00 of it, never the base fee.
  const invoice = (applied: string) => ({ kind: 'invoice', ref: 'in_1', detail: `usage 10.00, credit applied ${applied}` });

  it('less used than the credit could cover: what was billed that the credit covered', () => {
    const { drafts, notes } = at({ balance: '50', grants }, used(300));
    expect(drafts).toEqual([{
      category: 'pricing', confidence: 'potential', customer: 'a', key: 'credit', cause: 'credit_not_applied',
      title: 'a had 50.00 of prepaid credit the invoice could use, and the invoices use 3.00 for 8.00 of usage: 5.00 was billed that the credit covered',
      expected: '800', actual: '300', measure: 'amount_minor', amountMinor: -500,
      method: "the smaller of what the customer's credit held when the invoices were finalized (Stripe credit grants, by the provider's rules as Kirbege reads them) and the usage charges after discounts, minus the invoices' credit lines; potential: it rests on Kirbege's reading of those rules",
      evidence: [{ kind: 'model', ref: 'credgr_1', detail: '50.00 USD, granted 2026-01-02' }, invoice('3.00')],
    }]);
    expect(notes[0]).toBe(note('1 customer'));
  });

  it('a cent either way is rounding; two are not', () => {
    for (const applied of [799, 800, 801]) expect([applied, at({ balance: '50' }, used(applied)).drafts, at({ balance: '50' }, used(applied)).notes[0]]).toEqual([applied, [], note('1 customer')]);
    expect(at({ balance: '50' }, used(798)).drafts.map((d) => d.amountMinor)).toEqual([-2]);
    // More than Kirbege reads as there: its reading is off, so it is said and not reported.
    const more = at({ balance: '50' }, used(802));
    expect([more.drafts, more.notes]).toEqual([[], [
      "Prepaid credit for a: the invoices use 8.02 of credit, more than the 8.00 Kirbege reads from Stripe credit grants for 8.00 of this plan's usage (credit on other charges, or a rule Kirbege does not read): not compared.",
      'Discounts, credits, proration and tax on invoices are not compared with the plan (these invoices carry discounts 2.00 and credits 8.02 USD).']]);
  });

  it('credit the rules kept back while usage was paid for: to investigate, up to what was paid', () => {
    const held = (b: Partial<CreditBalance>, applied = 0) => at({ balance: String(applied / 100), grants, ...b }, used(applied)).drafts;
    expect(held({ held: '3' })).toEqual([{
      category: 'pricing', confidence: 'investigate', customer: 'a', key: 'credit-held', cause: 'credit_held_back',
      title: "a paid 8.00 for usage while holding 3.00 of prepaid credit that the provider's rules kept from this invoice",
      expected: '300', actual: '0', measure: 'amount_minor', amountMinor: -300,
      method: 'the smaller of the credit held in grants the provider did not use on these invoices and the usage the customer paid for; to investigate: the grant may be meant for another period, currency or price',
      evidence: [{ kind: 'model', ref: 'credgr_1', detail: '50.00 USD, granted 2026-01-02' }, invoice('0.00')],
    }]);
    expect(held({ held: '50' }, 600).map((d) => [d.title, d.amountMinor])).toEqual([["a paid 2.00 for usage while holding 50.00 of prepaid credit that the provider's rules kept from this invoice", -200]]);
    // Both kinds: the one in this currency is sized, the other only named.
    expect(held({ held: '3', heldOtherCurrencies: ['EUR'] }).map((d) => [d.title, d.amountMinor, d.method])).toEqual([[
      "a paid 8.00 for usage while holding 3.00 of prepaid credit (and credit in EUR) that the provider's rules kept from this invoice", -300,
      'the smaller of the credit held in grants the provider did not use on these invoices and the usage the customer paid for; credit in EUR is not added in; to investigate: the grant may be meant for another period, currency or price']]);
    // Nothing held, or no more than a cent paid: nothing to look into.
    expect([held({}), held({ held: '3' }, 799), held({ held: '3' }, 800)]).toEqual([[], [], []]);
    expect(held({ held: '3' }, 798)).toHaveLength(1);
  });

  it('credit held only in other currencies is named and never priced', () => {
    expect(at({ heldOtherCurrencies: ['EUR', 'GBP'] }, used(0)).drafts).toEqual([{
      category: 'pricing', confidence: 'investigate', customer: 'a', key: 'credit-held', cause: 'credit_held_back',
      title: "a paid 8.00 for usage while holding prepaid credit in EUR, GBP, which the provider's rules kept from this invoice in USD",
      expected: 'usd', actual: 'eur, gbp', measure: 'amount_minor', amountMinor: null,
      method: 'Not priced: the credit held is in another currency (EUR, GBP). To investigate: the grant may be meant for other invoices, or made in the wrong currency',
      evidence: [invoice('0.00')],
    }]);
  });

  it('counts the customers it checked, and names its source', () => {
    const two = terms([inv({}), inv({ id: 'in_2', customer: 'b' })], { creditBalances: { a: { balance: '0', asOfInvoices: true }, b: { balance: '0', asOfInvoices: true } } });
    expect(two.notes[0]).toBe(note('2 customers', "the provider's credit records"));
  });
});

describe('credit notes', () => {
  it('are shown with their size, to investigate: one invoice by its name, several by their number', () => {
    const one = inv({ creditNotesMinor: 250 });
    expect(terms([one, inv({ id: 'in_0', creditNotesMinor: 0 }), eur()], {}).drafts).toEqual([{
      category: 'pricing', confidence: 'investigate', customer: 'a', key: 'credit-notes', cause: 'credit_note',
      title: 'Invoice in_1 was credited 2.50 USD on credit notes after being issued', expected: '0', actual: '250', measure: 'amount_minor', amountMinor: 250,
      method: 'the credit notes on the invoices: money given back after they were issued, which no plan prices',
      evidence: [{ kind: 'invoice', ref: 'in_1', detail: 'credit notes 2.50 on an invoice of 10.00' }],
    }]);
    expect(terms([one, inv({ id: 'in_2', creditNotesMinor: 100 })], {}).drafts.map((d) => [d.title, d.amountMinor, d.evidence.map((e) => e.ref)]))
      .toEqual([['2 invoices were credited 3.50 USD on credit notes after being issued', 350, ['in_1', 'in_2']]]);
    expect(terms([], {}, ['a', 'nobody'])).toEqual({ drafts: [], notes: [NOTHING] });
    expect(terms([inv({ creditNotesMinor: 250, source: 'polar' })], {}).drafts[0]!.title).toBe('Invoice in_1 was credited 2.50 USD in refunds after being issued');
  });
  it('that nobody read are said to be unread: there may be some', () => {
    const notes = (...invs: NormalizedInvoice[]) => terms(invs, {}, ['a', 'b']).notes.filter((n) => n.startsWith('Credit notes'));
    expect(notes(inv({ creditNotesUnread: true }))).toEqual(['Credit notes and refunds made on the invoices of a: they were not read. What this report finds over-billed may have been given back already, so look for one before you credit it.']);
    expect(notes(inv({ creditNotesUnread: true }), inv({ id: 'in_2', customer: 'b', creditNotesUnread: true }))[0]).toContain('on the invoices of 2 customers: they were not read');
    expect(notes(inv({}))).toEqual([]);
  });
});

describe('commitments whose term ends in the period', () => {
  type Commitment = NonNullable<AssuranceInput['commitments']>[string][number];
  const k = (over: Partial<Commitment> = {}): Commitment => ({ id: 'com_1', name: 'Annual', amountMinor: 10_000, termEnd: period.end, usedBeforeMinor: 6000, trueUpMinor: null, source: 'Metronome contract', ...over });
  const at = (commitments: Commitment[], invoices = [inv({})], over: Partial<AssuranceInput> = {}) => terms(invoices, { commitments: { a: commitments }, ...over });
  const CHECKED = 'Commitments ending in the period: 1 is checked, the true-up against the commitment less the usage charges in its term.';

  it('what was left unused and never billed', () => {
    // 100.00 committed, 60.00 used before, 15.00 in the period on two invoices: 25.00 is due.
    const { drafts, notes } = at([k()], [inv({}), inv({ id: 'in_2', lines: [line('usage', 500), line('base_fee', 7000)] })]);
    expect(drafts).toEqual([{
      category: 'pricing', confidence: 'potential', customer: 'a', key: 'commitment:com_1', cause: 'commitment_shortfall',
      title: 'Commitment "Annual" of 100.00 ended with 25.00 unused, and no true-up was billed',
      expected: '2500', actual: '0', measure: 'amount_minor', amountMinor: 2500,
      method: "the commitment less what its term used (60.00 on earlier invoices, from Metronome contract, and 15.00 of usage in the term on this period's), minus the true-up billed; potential: the earlier use is the provider's own figure",
      evidence: [
        { kind: 'model', ref: 'Metronome contract', detail: `commitment "Annual" (com_1): 100.00 USD, term ending ${period.end}` },
        { kind: 'invoice', ref: 'in_1', detail: 'usage in the term 10.00' }, { kind: 'invoice', ref: 'in_2', detail: 'usage in the term 5.00' },
        { kind: 'invoice', ref: 'no true-up invoice', detail: 'no true-up recorded' },
      ],
    }]);
    expect(notes[0]).toBe(CHECKED);
  });

  it('a true-up of another amount; a cent is rounding', () => {
    const trueUp = (trueUpMinor: number) => at([k({ trueUpMinor, trueUpInvoice: 'in_true' })]).drafts;
    expect(trueUp(4000).map((d) => [d.title, d.expected, d.actual, d.amountMinor, d.evidence.at(-1)])).toEqual([[
      'The true-up for commitment "Annual" is 40.00; 100.00 committed less 70.00 used is 30.00', '3000', '4000', -1000, { kind: 'invoice', ref: 'in_true', detail: 'true-up 40.00' }]]);
    expect([2999, 3000, 3001].map((n) => trueUp(n))).toEqual([[], [], []]);
    expect([2998, 3002].map((n) => trueUp(n)[0]!.amountMinor)).toEqual([2, -2]);
  });

  it('is due once the term has ended, as this run sees it', () => {
    const later = at([k({ termEnd: '2026-02-10T12:00:00Z' })]);
    expect([later.drafts, later.notes]).toEqual([[], ['Commitment "Annual" for a: its term ends 2026-02-10, after this run, so its true-up is not due yet.', NOTHING]]);
    expect(at([k({ termEnd: '2026-02-05T00:00:00Z' })]).drafts).toHaveLength(1);
  });

  it('counts only usage of its own product, in the run\'s currency; a line that names no product may be its own', () => {
    const lines = [line('usage', 1000, { priceRef: 'prod_api' }), line('usage', 700, { priceRef: 'prod_other' }), line('usage', 200)];
    const used = (over: Partial<Commitment>) => at([k(over)], [inv({ lines }), eur({ creditNotesMinor: 0 })]).drafts.map((d) => [d.expected, d.evidence.length]);
    expect(used({ priceRef: 'prod_api' })).toEqual([['2800', 3]]);
    expect(used({})).toEqual([['2100', 3]]);
  });

  it('is not checked where usage is charged in a unit that is not money, and the note counts what was', () => {
    expect(at([k()], inTokens)).toEqual({ drafts: [], notes: [NOTHING] });
    expect(at([k({ trueUpMinor: 3000 }), k({ id: 'com_2', trueUpMinor: 3000 })]).notes[0]).toBe(CHECKED.replace('1 is', '2 are'));
    expect(at([])).toEqual({ drafts: [], notes: [NOTHING] });
  });
});
