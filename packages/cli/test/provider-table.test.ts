/**
 * One table of billing providers (packages/cli/src/providers.ts) over one registry of their IDs (core). `assure`
 * reads its sources through the table alone: there is one spelling of the source options, and every list of
 * providers elsewhere is the registry's.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseTestFile, PROVIDER_IDS, PROVIDER_LABELS, RUN_FOR_REAL, PROVIDER_NAMES, PROVIDER_SOURCES, resolvePlan, testFileSchema } from '../../core/src/index.js';
import { ASSURE_OPTIONS } from '../src/assure-options.js';
import { main } from '../src/cli.js';
import { GENERIC_PROVIDERS, PROVIDERS } from '../src/providers.js';

const METRIC = '33333333-3333-4333-8333-333333333333';
const PRODUCT = '55555555-5555-4555-8555-555555555555';

async function cli(args: string[]) {
  let out = '';
  let err = '';
  const code = await main(args, { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false });
  return { code, out, err };
}

describe('the provider table', () => {
  it('has an entry for every provider in the registry, named as the registry names it', () => {
    expect(Object.keys(PROVIDERS)).toEqual([...PROVIDER_IDS]);
    for (const id of PROVIDER_IDS) {
      expect(PROVIDERS[id].label, id).toBe(PROVIDER_LABELS[id]);
      expect(PROVIDERS[id].linkName, id).toMatch(new RegExp(`^${id}: \\{ `));
      expect(typeof PROVIDERS[id].open, id).toBe('function');
    }
    // The six on the shared read-only client can also be read outside a run (migrate, pricing).
    expect(PROVIDER_IDS.filter((id) => PROVIDERS[id].client)).toEqual([...GENERIC_PROVIDERS]);
    expect(PROVIDER_IDS.filter((id) => PROVIDERS[id].priceChanges)).toEqual(['stripe', 'metronome']);
    expect(PROVIDER_IDS.filter((id) => PROVIDERS[id].groupsUsage)).toEqual(['metronome', 'lago', 'orb', 'openmeter']);
  });

  it('is what --usage-from, --invoices-from and the config\'s assure.usage and assure.invoices accept', () => {
    expect(ASSURE_OPTIONS.usageFrom.choices).toEqual(PROVIDER_IDS);
    expect(ASSURE_OPTIONS.invoicesFrom.choices).toEqual(PROVIDER_IDS);
    expect(PROVIDER_SOURCES).toEqual(PROVIDER_IDS);
    expect(Object.keys(PROVIDER_NAMES)).toEqual([...PROVIDER_IDS]);
    // A plan can link to each of them, under its ID.
    const planKeys = Object.keys(testFileSchema.shape.plans.unwrap().valueType.shape);
    expect(PROVIDER_IDS.filter((id) => !planKeys.includes(id))).toEqual([]);
  });

  it('knows which reference on an invoice line belongs to which plan, for every provider', () => {
    const plan = {
      currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' },
      stripe: { price: 'price_1' }, metronome: { billableMetric: METRIC, product: PRODUCT }, lago: { billableMetric: 'tokens' }, orb: { billableMetric: 'orb_bm' },
      openmeter: { meter: 'om_meter', feature: 'om_feature' }, polar: { meter: 'pm', price: 'pp' }, chargebee: { itemPrice: 'ip' },
    };
    const file = parseTestFile({ version: 1, meter: { eventName: 'tokens' }, plans: { pro: plan } });
    expect(Object.fromEntries(PROVIDER_IDS.map((id) => [id, PROVIDERS[id].invoiceRef(file.plans.pro!)]))).toEqual({
      stripe: 'price_1', metronome: PRODUCT, lago: 'tokens', orb: 'orb_bm', openmeter: 'om_feature', polar: 'pp', chargebee: 'ip',
    });
    // The price handed to the engine carries none of the links.
    expect(resolvePlan(file, 'pro')).toEqual({ currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } });
  });
});

describe('what each provider\'s readers can say, which decides what can be confirmed there (core\'s proof.ts)', () => {
  // Pinned: turning one of these to true makes findings confirmed that were potential. Check what the reader reads first.
  it('is as the readers are', () => {
    const says = (s: object) => Object.entries(s).filter(([, v]) => v === true).map(([k]) => k).sort();
    expect(Object.fromEntries(PROVIDER_IDS.map((id) => [id, [says(PROVIDERS[id].says.usage), says(PROVIDERS[id].says.invoices)]]))).toEqual({
      stripe: [['tried'], ['credit', 'discounts', 'tried']],
      metronome: [['tried'], ['credit', 'discounts', 'tried']],
      lago: [['subscriptions', 'tried'], ['credit', 'discounts', 'tried']],
      orb: [['subscriptions'], ['credit', 'discounts', 'givenBack']],
      openmeter: [[], ['credit', 'discounts']],
      polar: [[], ['credit', 'discounts', 'givenBack']],
      chargebee: [['subscriptions'], ['credit', 'discounts', 'givenBack']],
    });
  });
  it('gives a reason for each thing a reader does not say, and the docs name the providers it costs', () => {
    for (const id of PROVIDER_IDS) for (const s of [PROVIDERS[id].says.usage, PROVIDERS[id].says.invoices]) {
      for (const [what, v] of Object.entries(s)) expect(v === true || v.length > 15, `${id} ${what}`).toBe(true);
    }
    const doc = readFileSync(join(__dirname, '../../../docs/revenue-assurance.md'), 'utf8').replace(/\s+/g, ' ');
    const without = PROVIDER_IDS.filter((id) => PROVIDERS[id].says.invoices.givenBack !== true && id !== 'stripe').map((id) => PROVIDER_LABELS[id]);
    expect(doc).toContain(`Credit notes on ${without.slice(0, -1).join(', ')} and ${without.at(-1)} invoices are not read`);
    // Stripe's are, and there are ways to give money back that are none.
    expect(PROVIDERS.stripe.says.invoices.givenBack).toContain('balance credit');
    expect(doc).toContain('Over-billing on a Stripe invoice is never confirmed');
  });
  it('says the reader was run for real only where the docs record it', () => {
    const row = /^\| Verified against a real account \|(.*)\|$/m.exec(readFileSync(join(__dirname, '../../../docs/providers.md'), 'utf8'))![1]!.split('|').map((x) => x.trim());
    expect(PROVIDER_IDS.filter((_, i) => row[i]!.startsWith('✓'))).toEqual([...RUN_FOR_REAL]);
    const doc = readFileSync(join(__dirname, '../../../docs/revenue-assurance.md'), 'utf8').replace(/\s+/g, ' ');
    const others = PROVIDER_IDS.filter((id) => !RUN_FOR_REAL.includes(id)).map((id) => PROVIDER_LABELS[id]);
    expect(doc).toContain(`nothing read from ${others.slice(0, -1).join(', ')} or ${others.at(-1)} is confirmed`);
  });
});

describe('one spelling of where a run reads from', () => {
  it('lists the providers once in the help, and no longer takes the four older flags', async () => {
    const help = (await cli(['assure', '--help'])).out.replace(/\s+/g, ' ');
    expect(help).toContain(`--usage-from <provider>`);
    expect(help).toContain(PROVIDER_IDS.map((id) => `"${id}"`).join(', '));
    for (const old of ['--stripe-usage', '--stripe-invoices', '--metronome-usage', '--metronome-invoices']) {
      expect(help, old).not.toContain(old);
      const r = await cli(['assure', '-c', 'kirbege.yml', '--period', '2026-01', old]);
      expect(r.code, old).not.toBe(0);
      expect(r.err, old).toContain(`unknown option '${old}'`);
    }
  });

  it('refuses a provider it does not know, naming the ones it does', async () => {
    const r = await cli(['assure', '-c', 'kirbege.yml', '--period', '2026-01', '--usage-from', 'paddle']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('Allowed choices are stripe, metronome, lago, orb, openmeter, polar, chargebee.');
  });

  it('says of a provider it no longer reads that it was removed, wherever it is named', async () => {
    const gone = 'Kirbege no longer reads 3scale';
    for (const flag of ['--usage-from', '--invoices-from']) {
      const r = await cli(['assure', '-c', 'kirbege.yml', '--period', '2026-01', flag, 'threescale']);
      expect(r.code, flag).not.toBe(0);
      expect(r.err, flag).toContain(gone);
      expect(r.err, flag).not.toContain('Allowed choices');
    }
    const init = await cli(['init', '--provider', 'threescale', '--force']);
    expect(init.code).not.toBe(0);
    expect(init.err).toContain(gone);
    const facts = await cli(['providers', 'threescale']);
    expect(facts.code).not.toBe(0);
    expect(facts.err).toContain(gone);
    expect(facts.err).not.toContain('Unknown provider');
    const migrate = await cli(['migrate', 'compare', '--from', 'threescale', '--to', 'stripe', '--period', '2026-01']);
    expect(migrate.code).not.toBe(0);
    expect(migrate.err).toContain(gone);
    // In a config: as a source, and as a link on a plan.
    const plan = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '1' } };
    expect(() => parseTestFile({ version: 1, meter: { eventName: 'hits' }, plans: { pro: plan }, assure: { usage: 'threescale' } })).toThrow(/assure\.usage is "threescale"\. Kirbege no longer reads 3scale/);
    expect(() => parseTestFile({ version: 1, meter: { eventName: 'hits' }, plans: { pro: plan }, assure: { invoices: 'threescale' } })).toThrow(/assure\.invoices is "threescale"/);
    expect(() => parseTestFile({ version: 1, meter: { eventName: 'hits' }, plans: { pro: { ...plan, threescale: { metric: 'hits' } } } })).toThrow(/plans\.pro has a "threescale" link\. Kirbege no longer reads 3scale.*Remove the link\./);
    // Any other name is still a name it does not know.
    expect(() => parseTestFile({ version: 1, meter: { eventName: 'hits' }, plans: { pro: plan }, assure: { usage: 'paddle' } })).toThrow(/Invalid config/);
  });
});
