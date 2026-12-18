/**
 * One rule for money in every adapter (core's minor.ts, through exactMinor, addMinor and toMinor): an amount is exact
 * in integer minor units or it is not used. Each reader is given the same awkward amounts through its own API shape:
 * the largest exact value, its negative, one past it, a fraction of a minor unit, and lines that each fit but add up
 * past the limit. None may come out rounded or cut off.
 */
import { describe, expect, it } from 'vitest';
import { MinorUnitRangeError, type NormalizedInvoice } from '@kirbege/core';
import {
  chargebeeClient, fetchChargebeeInvoices, fetchLagoInvoices, fetchOpenMeterInvoices, fetchOrbInvoices, fetchPolarInvoices, lagoClient, openmeterClient, orbClient, polarClient,
  type FetchLike,
} from '../src/index.js';
import { chargebeeDigits } from '../src/chargebee.js';
import { lagoDigits, subscriptionOf } from '../src/http.js';

const MAX = Number.MAX_SAFE_INTEGER;
const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
type Result = { invoices: NormalizedInvoice[]; warnings: string[] };

/** A provider API that answers each path with the given JSON text, so a number can be written exactly as a provider would send it. */
function api(routes: Record<string, string>): FetchLike {
  return async (url) => {
    const path = new URL(url).pathname;
    const route = Object.keys(routes).find((r) => new RegExp(`^${r}$`).test(path));
    return route ? { status: 200, text: async () => routes[route]! } : { status: 404, text: async () => '{}' };
  };
}
/** JSON with the amounts spliced in as written ("9007199254740993" stays that literal until the reader parses it). */
const json = (value: unknown, amounts: string[]) => JSON.stringify(value).replace(/"@(\d+)"/g, (_, i: string) => amounts[Number(i)]!);
const at = (i: number) => `@${i}` as unknown as number;

/** Each reader, given the amounts of an invoice's usage lines (and optionally a discount) in the provider's own units. */
const readers: { name: string; decimal: boolean; subscription: string | undefined; read: (lines: string[], o?: { discount?: string; subscription?: boolean }) => Promise<Result> }[] = [
  {
    name: 'Lago', decimal: false, subscription: 'sub_a+sub_b',
    read: (lines, o = {}) => fetchLagoInvoices(lagoClient('k', { allowLiveRead: true, baseUrl: 'http://localhost:3000/api/v1', fetch: api({
      '/api/v1/invoices': JSON.stringify({ invoices: [{ lago_id: 'inv', status: 'finalized', invoice_type: 'subscription' }], meta: { next_page: null } }),
      '/api/v1/invoices/inv': json({ invoice: {
        lago_id: 'inv', number: 'LAG-1', issuing_date: '2026-02-01', currency: 'USD', status: 'finalized', invoice_type: 'subscription',
        coupons_amount_cents: o.discount ? at(lines.length) : 0, credit_notes_amount_cents: 0, taxes_amount_cents: 0, total_amount_cents: 0,
        ...(o.subscription ? { subscriptions: [{ external_id: 'sub_b' }, { external_id: 'sub_a' }] } : {}),
        fees: lines.map((_, i) => ({ lago_id: `fee_${i}`, amount_cents: at(i), units: '1', from_date: '2026-01-01T00:00:00Z', to_date: '2026-01-31T23:59:59Z', item: { type: 'charge', code: 'api_calls', name: 'API calls' } })),
      } }, [...lines, o.discount ?? '0']),
    }) }), ['acme'], JAN, [{ plan: 'pro', billableMetric: 'api_calls' }]),
  },
  {
    name: 'Chargebee', decimal: false, subscription: 'sub_1',
    read: (lines, o = {}) => fetchChargebeeInvoices(chargebeeClient('k', 'acme-test', { fetch: api({
      '/api/v2/invoices': json({ list: [{ invoice: { id: 'cb_1', status: 'paid', currency_code: 'USD', ...(o.subscription ? { subscription_id: 'sub_1' } : {}), line_items: lines.map((_, i) => ({
        id: `li${i}`, date_from: 1767225600, date_to: 1769903999, quantity_in_decimal: '1', amount: at(i), entity_type: 'addon_item_price', entity_id: 'tokens-USD',
        ...(o.discount && i === 0 ? { discount_amount: at(lines.length) } : {}),
      })) } }] }, [...lines, o.discount ?? '0']),
    }) }), ['acme'], JAN, [{ plan: 'pro', itemPrice: 'tokens-USD' }]),
  },
  {
    name: 'Polar', decimal: false, subscription: 'sub_1',
    read: (lines, o = {}) => fetchPolarInvoices(polarClient('k', { baseUrl: 'https://sandbox-api.polar.sh', fetch: api({
      '/v1/orders/': json({ pagination: { total_count: 1, max_page: 1 }, items: [{ id: 'o1', status: 'paid', currency: 'usd', invoice_number: 'POL-1', billing_reason: 'subscription_cycle',
        ...(o.subscription ? { subscription_id: 'sub_1' } : {}), discount_amount: o.discount ? at(lines.length) : 0, subtotal_amount: 0,
        items: lines.map((_, i) => ({ id: `i${i}`, label: 'Tokens', amount: at(i), proration: false, product_price_id: 'price_metered', start_timestamp: JAN.start, end_timestamp: JAN.end })) }] }, [...lines, o.discount ?? '0']),
    }) }), ['acme'], JAN, [{ plan: 'pro', meter: 'm1', price: 'price_metered' }]),
  },
  {
    name: 'Orb', decimal: true, subscription: 'sub_1',
    read: (lines, o = {}) => fetchOrbInvoices(orbClient('k', { allowLiveRead: true, fetch: api({
      '/v1/invoices': JSON.stringify({ data: [{ id: 'inv_1', invoice_number: 'ORB-1', currency: 'USD', status: 'paid', invoice_source: 'subscription', ...(o.subscription ? { subscription: { id: 'sub_1' } } : {}),
        line_items: lines.map((amount, i) => ({ id: `l${i}`, name: `l${i}`, quantity: 1, subtotal: amount, start_date: '2026-01-01T00:00:00+00:00', end_date: '2026-02-01T00:00:00+00:00', grouping: null,
          adjustments: o.discount && i === 0 ? [{ adjustment_type: 'amount_discount', amount: o.discount }] : [], price: { id: 'p', price_type: 'usage_price', billable_metric: { id: 'bm' } } })) }],
      pagination_metadata: { has_more: false, next_cursor: null } }),
    }) }), ['acme'], JAN, [{ plan: 'pro', billableMetric: 'bm' }]),
  },
  {
    name: 'OpenMeter', decimal: true, subscription: undefined,
    read: (lines, o = {}) => fetchOpenMeterInvoices(openmeterClient('k', { allowLiveRead: true, fetch: api({
      '/api/v1/customers': JSON.stringify({ items: [{ id: '01HCUST', key: 'acme' }] }),
      '/api/v1/billing/invoices': JSON.stringify({ totalCount: 1, page: 1, pageSize: 100, items: [{ id: '01HINV', number: 'OM-1', currency: 'USD', status: 'issued',
        lines: lines.map((amount, i) => ({ id: `l${i}`, name: 'Tokens', type: 'usage_based', featureKey: 'tokens', meteredQuantity: '1', quantity: '1', totals: { amount, ...(o.discount && i === 0 ? { discountsTotal: o.discount } : {}) }, period: { from: JAN.start, to: JAN.end } })) }] }),
    }) }), ['acme'], JAN, [{ plan: 'pro', meter: 'tokens' }]),
  },
];
/** The same number of minor units, as this provider writes it: integer cents, or a decimal string in dollars. */
const amount = (decimal: boolean, minor: bigint): string => {
  if (!decimal) return minor.toString();
  const neg = minor < 0n;
  const digits = (neg ? -minor : minor).toString().padStart(3, '0');
  return `${neg ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
};
const usage = (r: Result) => r.invoices[0]!.lines.filter((l) => l.kind === 'usage').map((l) => l.amountMinor);

describe.each(readers)('$name invoice amounts', ({ decimal, read, subscription }) => {
  const a = (minor: bigint | number) => amount(decimal, BigInt(minor));

  it('ordinary, zero and negative amounts come through exactly, with their sign', async () => {
    const r = await read([a(1250), a(0), a(-1250), a(1)]);
    expect(usage(r)).toEqual([1250, 0, -1250, 1]);
    expect(r.invoices[0]!.totalMinor).toBe(1);
    expect(r.warnings).toEqual([]);
  });

  it('the largest exact amount, and its negative, are kept to the last unit', async () => {
    expect(usage(await read([a(MAX)]))).toEqual([MAX]);
    expect((await read([a(MAX)])).invoices[0]!.totalMinor).toBe(MAX);
    expect(usage(await read([a(-MAX)]))).toEqual([-MAX]);
    // A credit as large as the charge: the total is exactly what is left.
    const net = await read([a(MAX), a(-MAX), a(7)]);
    expect(net.invoices[0]!.totalMinor).toBe(7);
  });

  it('one unit past the limit stops the run: it is never compared as its rounded neighbour', async () => {
    for (const over of [BigInt(MAX) + 1n, BigInt(MAX) + 2n, -BigInt(MAX) - 2n, 10n ** 30n]) {
      await expect(read([a(over)])).rejects.toBeInstanceOf(MinorUnitRangeError);
    }
    await expect(read([a(BigInt(MAX) + 2n)])).rejects.toThrow(/outside the range|not a whole number/);
  });

  it('lines that each fit but add up past the limit stop the run too', async () => {
    await expect(read([a(MAX), a(1)])).rejects.toThrow(/9007199254740992 minor units is outside the range/);
    await expect(read([a(-MAX), a(-1)])).rejects.toBeInstanceOf(MinorUnitRangeError);
    await expect(read([a(2n ** 52n), a(2n ** 52n)])).rejects.toBeInstanceOf(MinorUnitRangeError);
  });

  it('a fraction of a minor unit is never rounded into an amount', async () => {
    const half = decimal ? '12.505' : '1250.5';
    if (decimal) {
      // These providers can price finer than a cent: the invoice is left out, and the run says so.
      const r = await read([half]);
      expect(r.invoices).toEqual([]);
      expect(r.warnings).toEqual([expect.stringMatching(/has amounts finer than the USD minor unit; it is not compared/)]);
    } else {
      // These providers send integer cents: a fraction means the answer is not what it should be.
      await expect(read([half])).rejects.toThrow(/1250\.5 is not a whole number of minor units/);
    }
  });

  it('a discount is held to the same rule', async () => {
    const ok = await read([a(5000)], { discount: a(500) });
    expect(ok.invoices[0]!.lines.filter((l) => l.kind === 'discount').map((l) => l.amountMinor)).toEqual([-500]);
    expect(ok.invoices[0]!.totalMinor).toBe(4500);
    await expect(read([a(5000)], { discount: a(BigInt(MAX) + 2n) })).rejects.toBeInstanceOf(MinorUnitRangeError);
    // A charge and a discount that each fit: the total passes the limit on the negative side.
    await expect(read([a(-2)], { discount: a(MAX) })).rejects.toBeInstanceOf(MinorUnitRangeError);
  });

  it('names the subscription the invoice bills when the provider does, and the price of each usage line', async () => {
    expect((await read([a(100)], { subscription: true })).invoices[0]!.subscription).toBe(subscription);
    expect((await read([a(100)])).invoices[0]!.subscription).toBeUndefined();
    expect((await read([a(100)])).invoices[0]!.lines[0]!.priceRef).toEqual(expect.any(String));
  });
});

describe('integer cents that are not numbers', () => {
  it('null, a string or a missing amount from an integer-cents provider is refused, not read as zero', async () => {
    for (const reader of readers.filter((r) => !r.decimal)) {
      for (const bad of ['null', '"12.5"', '"1e3"', '""', '{}', 'true']) await expect(reader.read([bad])).rejects.toBeInstanceOf(MinorUnitRangeError);
      // Whole cents written as a string are still exact whole cents.
      expect((await reader.read(['"1250"'])).invoices[0]!.lines[0]!.amountMinor).toBe(1250);
    }
  });
});

describe('subscriptionOf', () => {
  it('none when the provider names none; several are sorted, so the same set always reads the same', () => {
    expect(subscriptionOf([])).toEqual({});
    expect(subscriptionOf([null, undefined, ''])).toEqual({});
    expect(subscriptionOf(['sub_1'])).toEqual({ subscription: 'sub_1' });
    expect(subscriptionOf(['b', 'a', 'b', null])).toEqual({ subscription: 'a+b' });
  });
});

describe('the decimals an invoice is written with', () => {
  it('every reader that knows its provider\'s says so on the invoice', async () => {
    for (const r of readers) {
      const [inv] = (await r.read(['12'])).invoices;
      // Polar does not document its scale, so nothing is claimed for it: its amounts are taken to be in the plan's.
      expect(inv!.minorUnitDigits, r.name).toBe(r.name === 'Polar' ? undefined : 2);
    }
  });

  it('Lago: ISO 4217\'s decimals, and none for the forint; Chargebee: two, but for the currencies it lists with none', () => {
    // currency, Lago (the money gem, 7.0.2), Chargebee (its list of supported currencies). Read 2026-12-15.
    for (const [currency, lago, chargebee] of [['USD', 2, 2], ['HUF', 0, 2], ['ISK', 0, 0], ['UGX', 0, 2], ['JPY', 0, 0], ['KWD', 3, 2], ['BHD', 3, 2], ['RWF', 0, 2], ['KRW', 0, 0]] as const) {
      expect([currency, lagoDigits(currency), chargebeeDigits(currency)]).toEqual([currency, lago, chargebee]);
    }
  });
});
