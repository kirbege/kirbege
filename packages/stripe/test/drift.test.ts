/**
 * Offline tests for `kirbege drift --from stripe` against a fake Stripe catalog shaped like Stripe's API objects.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseTestFileText } from '@kirbege/core';
import { checkStripeDrift, minorToMajor, stripeMinorDigits, stripeScaleWarnings, StripeClient } from '../src/index.js';
import { fakeCatalog, KEY, metered, meter } from './fake-catalog.js';
import { main } from '../../cli/src/cli.js';


const file = (plan: string, extra = '') => parseTestFileText(`
version: 1
meter: { eventName: api_requests${extra} }
plans:
  api:
${plan.replace(/^/gm, '    ')}
scenarios:
  - name: s
    plan: api
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    events: [{ id: e1, customer: c, timestamp: "2026-01-02T00:00:00Z", quantity: 1 }]
    expect: { usage: 1 }
`, 'test.yml');

const check = (yaml: string, prices: Record<string, unknown>[], meters?: Record<string, unknown>[], opts = {}) => {
  const f = fakeCatalog(prices, meters);
  return checkStripeDrift(new StripeClient(KEY, { fetch: f.fetch }), file(yaml), opts).then((r) => ({ ...r, calls: f.calls }));
};
const errors = (r: { plans: { findings: { level: string; message: string }[] }[] }) => r.plans.flatMap((p) => p.findings.filter((f) => f.level === 'error').map((f) => f.message));

describe('minorToMajor', () => {
  it.each([['1', 2, '0.01'], ['1234.5', 2, '12.345'], ['0.5', 2, '0.005'], ['100', 2, '1'], ['0', 2, '0'], ['500', 0, '500']])('%s minor (%i digits) = %s', (v, d, out) => {
    expect(minorToMajor(v, d)).toBe(out);
  });
});

describe('the scale of a Stripe amount, by currency', () => {
  // docs/stripe-verification.md, "Amount scale": JPY, UGX and ISK measured in test mode; the three-decimal five from Stripe's documentation.
  it.each([['usd', 2], ['eur', 2], ['jpy', 0], ['krw', 0], ['JPY', 0], ['ugx', 2], ['isk', 2], ['huf', 2], ['twd', 2], ['kwd', 3], ['bhd', 3], ['jod', 3], ['omr', 3], ['tnd', 3], ['KWD', 3]])('%s amounts carry %i decimals', (currency, digits) => {
    expect(stripeMinorDigits(currency)).toBe(digits);
  });

  it('a plan on another scale than Stripe\'s is named, with the factor and the fix', () => {
    expect(stripeScaleWarnings({ a: { currency: 'usd' }, b: { currency: 'jpy', minorUnitDigits: 0 }, c: { currency: 'kwd', minorUnitDigits: 3 }, d: { currency: 'ugx' } })).toEqual([]);
    // A plan without minorUnitDigits takes the engine's default, which is Stripe's scale: nothing to warn about.
    expect(stripeScaleWarnings({ yen: { currency: 'jpy' }, dinar: { currency: 'kwd' }, krona: { currency: 'isk' } })).toEqual([]);
    expect(stripeScaleWarnings({ yen: { currency: 'jpy', minorUnitDigits: 2 }, dinar: { currency: 'kwd', minorUnitDigits: 2 }, shilling: { currency: 'UGX', minorUnitDigits: 0 } })).toEqual([
      'Plan yen: Stripe counts JPY amounts with 0 decimals, the plan says 2 (minorUnitDigits). Amounts read from Stripe would be out by a factor of 100: set minorUnitDigits: 0.',
      'Plan dinar: Stripe counts KWD amounts with 3 decimals, the plan says 2 (minorUnitDigits). Amounts read from Stripe would be out by a factor of 10: set minorUnitDigits: 3.',
      'Plan shilling: Stripe counts UGX amounts with 2 decimals, the plan says 0 (minorUnitDigits). Amounts read from Stripe would be out by a factor of 100: set minorUnitDigits: 2.',
    ]);
  });
});

describe('drift --from stripe', () => {
  it('a three-decimal currency: 5120 is 5.120 KWD, not 51.20', async () => {
    const kwd = metered({ currency: 'kwd', unit_amount_decimal: '5120' });
    const right = await check(`currency: kwd\nminorUnitDigits: 3\nusage: { type: per_unit, unitPrice: "5.12" }\nstripe: { price: price_usage }`, [kwd]);
    expect(right.plans[0]!.findings).toEqual([]);
    expect(right.plans[0]!.samples.find((s) => s.quantity === '1')).toMatchObject({ file: '5.120', stripe: '5.120', match: true });
    // Without minorUnitDigits the plan is on Stripe's three decimals by default, and matches.
    const byDefault = await check(`currency: kwd\nusage: { type: per_unit, unitPrice: "5.12" }\nstripe: { price: price_usage }`, [kwd]);
    expect(byDefault.plans[0]!.findings).toEqual([]);
    // The reading this replaces (two decimals) no longer matches, and a plan set to two decimals is told why.
    const wrong = await check(`currency: kwd\nminorUnitDigits: 2\nusage: { type: per_unit, unitPrice: "51.20" }\nstripe: { price: price_usage }`, [kwd]);
    expect(wrong.ok).toBe(false);
    expect(wrong.plans[0]!.findings.map((f) => f.message).join('\n')).toMatch(/Stripe counts KWD amounts with 3 decimals, the plan says 2/);
  });

  it('UGX and ISK carry two decimals in Stripe: 500 is 5.00, and a base fee reads the same way', async () => {
    const ugx = metered({ currency: 'ugx', unit_amount_decimal: '500' });
    const fee = { id: 'price_base', active: true, currency: 'ugx', type: 'recurring', livemode: false, billing_scheme: 'per_unit', unit_amount_decimal: '1000000', recurring: { interval: 'month', usage_type: 'licensed', meter: null } };
    const r = await check(`currency: ugx\nbaseFee: "10000"\nusage: { type: per_unit, unitPrice: "5" }\nstripe: { price: price_usage, basePrice: price_base }`, [ugx, fee]);
    expect(r.plans[0]!.findings).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('a matching per-unit price passes, using only GET requests', async () => {
    const r = await check(`currency: usd\nusage: { type: per_unit, unitPrice: "0.01" }\nstripe: { price: price_usage }`, [metered()]);
    expect(errors(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.plans[0]!.samples.every((s) => s.match)).toBe(true);
    expect(r.calls.every((c) => c.startsWith('GET '))).toBe(true);
  });

  it('equivalent shapes agree: includedUnits 1000 equals a $0 first tier up to 1000', async () => {
    const tiered = metered({ billing_scheme: 'tiered', tiers_mode: 'graduated', unit_amount_decimal: null, tiers: [
      { up_to: 1000, unit_amount_decimal: '0', flat_amount_decimal: null },
      { up_to: null, unit_amount_decimal: '1', flat_amount_decimal: null },
    ] });
    const r = await check(`currency: usd\nincludedUnits: 1000\nusage: { type: per_unit, unitPrice: "0.01" }\nstripe: { price: price_usage }`, [tiered]);
    expect(errors(r)).toEqual([]);
    expect(r.plans[0]!.samples.map((s) => s.quantity)).toEqual(expect.arrayContaining(['999', '1000', '1001']));
  });

  it('a price edited in Stripe is reported with the quantities where charges differ', async () => {
    const r = await check(`currency: usd\nusage: { type: per_unit, unitPrice: "0.01" }\nstripe: { price: price_usage }`, [metered({ unit_amount_decimal: '2' })]);
    expect(r.ok).toBe(false);
    expect(errors(r)[0]).toMatch(/usage charges differ at \d+ of \d+ quantities/);
    expect(r.plans[0]!.samples.find((s) => s.quantity === '1')).toMatchObject({ file: '0.01', stripe: '0.02', match: false });
  });

  it('a moved tier boundary is caught at the boundary', async () => {
    const tiers = (b: number) => [{ up_to: b, unit_amount_decimal: '2', flat_amount_decimal: null }, { up_to: null, unit_amount_decimal: '1', flat_amount_decimal: null }];
    const yaml = `currency: usd\nusage: { type: graduated, tiers: [{ upTo: 100, unitPrice: "0.02" }, { upTo: inf, unitPrice: "0.01" }] }\nstripe: { price: price_usage }`;
    expect((await check(yaml, [metered({ billing_scheme: 'tiered', tiers_mode: 'graduated', tiers: tiers(100) })])).ok).toBe(true);
    const moved = await check(yaml, [metered({ billing_scheme: 'tiered', tiers_mode: 'graduated', tiers: tiers(200) })]);
    expect(moved.plans[0]!.samples.filter((s) => !s.match).map((s) => s.quantity)).toContain('101');
    expect(moved.plans[0]!.samples.find((s) => s.quantity === '100')!.match).toBe(true);
  });

  it('volume tiers with flat fees, fractional cents and transform_quantity translate exactly', async () => {
    const volume = metered({ billing_scheme: 'tiered', tiers_mode: 'volume', tiers: [
      { up_to: 10, unit_amount_decimal: '0.5', flat_amount_decimal: '100' },
      { up_to: null, unit_amount_decimal: '0.25', flat_amount_decimal: '0' },
    ] });
    const v = await check(`currency: usd\nusage: { type: volume, tiers: [{ upTo: 10, unitPrice: "0.005", flatFee: "1" }, { upTo: inf, unitPrice: "0.0025" }] }\nstripe: { price: price_usage }`, [volume]);
    expect(errors(v)).toEqual([]);
    const pkg = await check(`currency: usd\nusage: { type: package, packageSize: 1000, packagePrice: "2", round: up }\nstripe: { price: price_usage }`,
      [metered({ unit_amount_decimal: '200', transform_quantity: { divide_by: 1000, round: 'up' } })]);
    expect(errors(pkg)).toEqual([]);
    const wrongRound = await check(`currency: usd\nusage: { type: package, packageSize: 1000, packagePrice: "2", round: down }\nstripe: { price: price_usage }`,
      [metered({ unit_amount_decimal: '200', transform_quantity: { divide_by: 1000, round: 'up' } })]);
    expect(wrongRound.ok).toBe(false);
  });

  it('reports structural drift: currency, licensed price, meter event name, aggregation, status and payload keys', async () => {
    const r = await check(`currency: usd\nusage: { type: per_unit, unitPrice: "0.01" }\nstripe: { price: price_usage }`,
      [metered({ currency: 'eur' })], [meter({ event_name: 'api_calls', status: 'inactive', default_aggregation: { formula: 'count' }, value_settings: { event_payload_key: 'units' } })],
      { payloadKeys: [{ customerKey: 'stripe_customer_id', valueKey: 'value', source: 'eventsFile rec.jsonl' }] });
    const e = errors(r).join('\n');
    expect(e).toMatch(/currency: file says USD, Stripe price is EUR/);
    expect(e).toMatch(/meter mtr_1 is inactive/);
    expect(e).toMatch(/event name: file says "api_requests", the meter counts "api_calls"/);
    expect(e).toMatch(/aggregation: file says sum, the meter uses count/);
    expect(e).toMatch(/rec.jsonl: the app's value is read from payload "value", the meter reads "units"/);
    const licensed = await check(`currency: usd\nusage: { type: per_unit, unitPrice: "0.01" }\nstripe: { price: price_usage }`,
      [metered({ recurring: { interval: 'month', usage_type: 'licensed', meter: null } })]);
    expect(errors(licensed).join('\n')).toMatch(/not a metered recurring price/);
  });

  it('finds prices by lookup key, and reports missing prices', async () => {
    expect((await check(`currency: usd\nusage: { type: per_unit, unitPrice: "0.01" }\nstripe: { lookupKey: api_usage }`, [metered()])).ok).toBe(true);
    expect(errors(await check(`currency: usd\nusage: { type: per_unit, unitPrice: "0.01" }\nstripe: { lookupKey: nope }`, [metered()]))[0]).toMatch(/no price has lookup key "nope"/);
    expect(errors(await check(`currency: usd\nusage: { type: per_unit, unitPrice: "0.01" }\nstripe: { price: price_gone }`, [metered()]))[0]).toMatch(/price price_gone does not exist/);
  });

  it('checks the base fee against its licensed price, and notes what a price cannot express', async () => {
    const base = { id: 'price_base', active: true, currency: 'usd', type: 'recurring', livemode: false, billing_scheme: 'per_unit', unit_amount_decimal: '2900', recurring: { interval: 'month', usage_type: 'licensed', meter: null } };
    const yaml = (fee: string) => `currency: usd\nbaseFee: "${fee}"\nminimumCharge: "5"\nusage: { type: per_unit, unitPrice: "0.01" }\nstripe: { price: price_usage, basePrice: price_base }`;
    expect((await check(yaml('29'), [metered(), base])).ok).toBe(true);
    const r = await check(yaml('39'), [metered(), base]);
    expect(errors(r)).toEqual(['base fee: file says 39 USD, Stripe price price_base charges 29 USD']);
    expect(r.plans[0]!.findings.some((f) => f.level === 'note' && /minimumCharge/.test(f.message))).toBe(true);
  });

  it('rejects a plan link with both or neither of price and lookupKey', () => {
    expect(() => file(`currency: usd\nusage: { type: per_unit, unitPrice: "0.01" }\nstripe: { price: a, lookupKey: b }`)).toThrow(/exactly one of price or lookupKey/);
  });
});

describe('kirbege drift --from stripe (CLI)', () => {
  const run = async (yaml: string, env: Record<string, string>, prices: Record<string, unknown>[] = [metered()]) => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-drift-'));
    const path = join(dir, 'billing-tests.yml');
    writeFileSync(path, yaml);
    const f = fakeCatalog(prices);
    let out = '';
    const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { out += s; }, color: false, env, fetch: f.fetch };
    return { code: await main(['drift', path, '--from', 'stripe'], io), out };
  };
  const suite = (link: string, price = '"0.01"') => `version: 1
meter: { eventName: api_requests }
plans:
  api: { currency: usd, usage: { type: per_unit, unitPrice: ${price} }${link} }
scenarios:
  - name: from a recording that does not exist yet
    plan: api
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    eventsFile: { path: recordings/missing.jsonl, valueKey: units }
    expect: { usage: 1 }
`;

  it('exits 0 with no drift, without needing the recordings, and never prints the key', async () => {
    const r = await run(suite(', stripe: { price: price_usage }'), { STRIPE_SECRET_KEY: KEY }, [metered()]);
    expect(r.out).toMatch(/eventsFile recordings\/missing.jsonl: the app's value is read from payload "units", the meter reads "value"/);
    expect(r.code).toBe(1);
    const ok = await run(suite(', stripe: { price: price_usage }').replace(', valueKey: units', ''), { STRIPE_SECRET_KEY: KEY });
    expect(ok.out).toContain('No drift');
    expect(ok.code).toBe(0);
    expect(ok.out + r.out).not.toContain(KEY.slice(8));
  });

  it('exits 1 on a price change and lists the quantities', async () => {
    const r = await run(suite(', stripe: { price: price_usage }', '"0.02"').replace(', valueKey: units', ''), { STRIPE_SECRET_KEY: KEY });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/at 1 units: file 0.02, Stripe 0.01/);
  });

  it('exits 2 when no plan is linked or the key is live', async () => {
    expect((await run(suite(''), { STRIPE_SECRET_KEY: KEY })).out).toMatch(/No plan is linked to a Stripe price/);
    expect((await run(suite(''), { STRIPE_SECRET_KEY: KEY })).code).toBe(2);
    const live = await run(suite(', stripe: { price: price_usage }'), { STRIPE_SECRET_KEY: 'sk_live_abc' });
    expect(live.code).toBe(2);
    expect(live.out).toMatch(/Refusing a LIVE Stripe key/);
  });
});
