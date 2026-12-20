import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseTestFileText } from '@kirbege/core';
import { checkStripeDrift, importStripePlans, mergeImport, StripeClient } from '../src/index.js';
import { main } from '../../cli/src/cli.js';
import { fakeCatalog, KEY, metered, meter } from './fake-catalog.js';

const graduatedFree = metered({ billing_scheme: 'tiered', tiers_mode: 'graduated', unit_amount_decimal: null, tiers: [
  { up_to: 1000, unit_amount_decimal: '0', flat_amount_decimal: null },
  { up_to: null, unit_amount_decimal: '0.5', flat_amount_decimal: null },
] });
const volume = metered({ id: 'price_vol', lookup_key: 'vol', billing_scheme: 'tiered', tiers_mode: 'volume', tiers: [
  { up_to: 10000, unit_amount_decimal: '0.2', flat_amount_decimal: '500' },
  { up_to: null, unit_amount_decimal: '0.1', flat_amount_decimal: null },
] });
const base = { id: 'price_base', active: true, currency: 'usd', type: 'recurring', livemode: false, billing_scheme: 'per_unit', unit_amount_decimal: '2900', recurring: { interval: 'month', usage_type: 'licensed', meter: null } };
const catalog = () => fakeCatalog([graduatedFree, volume, base]);
const client = (f = catalog()) => new StripeClient(KEY, { fetch: f.fetch });

const EXISTING = `# Billing tests for the API product. Owned by the billing team.
version: 1

meter:
  eventName: old_name # renamed in Stripe last quarter

plans:
  # The main plan
  api:
    currency: usd
    minimumCharge: "5"
    usage: { type: per_unit, unitPrice: "0.01" }
  legacy:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.02" }

scenarios:
  - name: a customer under the allowance owes nothing
    plan: api
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    events: [{ id: e1, customer: c, timestamp: "2026-01-02T00:00:00Z", quantity: 500, eventName: api_requests }]
    expect: { total: "0" }
`;

describe('import --from stripe', () => {
  it('writes the scale Stripe uses for the currency: 3 decimals for KWD, 0 for JPY, and nothing for the usual 2', async () => {
    const one = async (currency: string, unit: string) => {
      const f = fakeCatalog([metered({ currency, unit_amount_decimal: unit })]);
      return (await importStripePlans(new StripeClient(KEY, { fetch: f.fetch }), [{ plan: 'api', price: 'price_usage' }])).plans[0]!.plan;
    };
    expect(await one('kwd', '5120')).toEqual({ currency: 'kwd', minorUnitDigits: 3, usage: { type: 'per_unit', unitPrice: '5.12' }, stripe: { price: 'price_usage' } });
    expect(await one('jpy', '20')).toEqual({ currency: 'jpy', minorUnitDigits: 0, usage: { type: 'per_unit', unitPrice: '20' }, stripe: { price: 'price_usage' } });
    // UGX has no minor unit, but Stripe writes it with two decimals (500 is 5.00): measured in test mode.
    expect(await one('ugx', '500')).toEqual({ currency: 'ugx', usage: { type: 'per_unit', unitPrice: '5' }, stripe: { price: 'price_usage' } });
  });

  it('removes the placeholder plan init wrote when the price is imported under another name', async () => {
    const init = `version: 1
meter:
  eventName: your_event_name          # PLACEHOLDER: the meter event name
  profile: stripe
plans:
  # Your price. Import it instead: npx kirbege import --from stripe --plan standard=price_...
  standard:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.01" }   # PLACEHOLDER: your price
assure:
  ledger: usage.csv
`;
    const imported = await importStripePlans(client(), [{ plan: 'payg', price: 'price_usage' }]);
    const { text, changes } = mergeImport(init, imported, 'kirbege.yml');
    expect(changes.at(-1)).toBe('plan standard: removed (the placeholder `kirbege init` wrote; payg takes its place)');
    // One plan is left, with no mark for assure to refuse and no stale note about importing "standard".
    expect(Object.keys(parseTestFileText(text, 'kirbege.yml', 'yaml').plans)).toEqual(['payg']);
    expect(text).not.toMatch(/PLACEHOLDER|standard/);
    // Under its own name the placeholder is replaced, as before, and nothing is said to be removed.
    const same = mergeImport(init, await importStripePlans(client(), [{ plan: 'standard', price: 'price_usage' }]), 'kirbege.yml');
    expect(same.changes.some((c) => c.includes('removed'))).toBe(false);
    expect(Object.keys(parseTestFileText(same.text, 'kirbege.yml', 'yaml').plans)).toEqual(['standard']);
  });

  it('writes an allowance price the way people say it, and the result has no drift', async () => {
    const imported = await importStripePlans(client(), [{ plan: 'api', price: 'price_usage', basePrice: 'price_base' }]);
    expect(imported.plans[0]!.plan).toEqual({
      currency: 'usd', baseFee: '29', includedUnits: 1000, usage: { type: 'per_unit', unitPrice: '0.005' },
      stripe: { price: 'price_usage', basePrice: 'price_base' },
    });
    const { text } = mergeImport(EXISTING, imported, 'billing-tests.yml');
    const drift = await checkStripeDrift(client(), parseTestFileText(text, 'x', 'yaml'));
    expect(drift.plans.find((p) => p.plan === 'api')!.findings.filter((f) => f.level === 'error')).toEqual([]);
  });

  it('edits the file in place: comments, other plans and scenarios survive; Stripe-only settings are kept', async () => {
    const imported = await importStripePlans(client(), [{ plan: 'api', price: 'price_usage' }]);
    const { text, changes } = mergeImport(EXISTING, imported, 'billing-tests.yml');
    expect(text).toContain('# Billing tests for the API product. Owned by the billing team.');
    expect(text).toContain('# The main plan');
    expect(text).toContain('legacy:');
    expect(text).toContain('a customer under the allowance owes nothing');
    expect(text).toMatch(/eventName: api_requests/);
    expect(text).toContain('usage: { type: per_unit, unitPrice: "0.005" }');
    expect(text).toContain('stripe: { price: price_usage }');
    const plan = parseTestFileText(text, 'x', 'yaml').plans.api!;
    expect(plan.minimumCharge).toBe('5');
    expect(changes).toEqual([
      'meter.eventName: "old_name" → "api_requests" (from meter mtr_1)',
      'plan api: updated includedUnits, usage, stripe from price_usage',
      '  kept from the file (not part of a Stripe price): minimumCharge',
      // The plan as the file now has it, so the price that was read is on the screen.
      '    currency: usd',
      '    includedUnits: 1000',
      '    minimumCharge: "5"',
      '    usage:',
      '      type: per_unit',
      '      unitPrice: "0.005"',
      '    stripe:',
      '      price: price_usage',
    ]);
    // Importing again changes nothing.
    const again = mergeImport(text, imported, 'billing-tests.yml');
    expect(again.text).toBe(text);
    expect(again.changes).toEqual(['plan api: unchanged (price_usage)']);
    // The same price written another way is unchanged; one that differs past a float's sixteen digits is not.
    const written = (price: string) => mergeImport(text.replace('unitPrice: "0.005"', `unitPrice: "${price}"`), imported, 'billing-tests.yml').changes[0];
    expect(written('0.0050')).toBe('plan api: unchanged (price_usage)');
    expect(written('0.0050000000000000001')).toBe('plan api: updated usage from price_usage');
  });

  it('writes tiers in flow style and finds prices by lookup key', async () => {
    const imported = await importStripePlans(client(), [{ plan: 'bulk', lookupKey: 'vol' }]);
    const { text } = mergeImport(EXISTING, imported, 'f.yml');
    expect(text).toContain('- { upTo: 10000, unitPrice: "0.002", flatFee: "5" }');
    expect(text).toContain('- { upTo: inf, unitPrice: "0.001" }');
    expect(text).toContain('stripe: { lookupKey: vol }');
  });

  it('creates a valid configuration file when there is none', async () => {
    const imported = await importStripePlans(client(), [{ plan: 'api', price: 'price_usage' }]);
    const { text, changes } = mergeImport(undefined, imported, 'billing-tests.yml');
    expect(changes[0]).toBe('created billing-tests.yml');
    const file = parseTestFileText(text, 'x', 'yaml');
    expect(file.meter.eventName).toBe('api_requests');
    expect(file.scenarios).toEqual([]);
    expect(text).toContain('POST /__kirbege/expect');
    expect(text).toMatch(/^plans:\n {2}api:\n {4}currency: usd\n {4}includedUnits: 1000\n/m);
  });

  it('reads a meter that keeps one event per day, and drift names a file that leaves it out', async () => {
    const daily = () => new StripeClient(KEY, { fetch: fakeCatalog([metered()], [meter({ event_time_window: 'day' })]).fetch });
    const imported = await importStripePlans(daily(), [{ plan: 'api', price: 'price_usage' }]);
    expect(imported.meter.eventTimeWindow).toBe('day');
    const { text, changes } = mergeImport(undefined, imported, 'billing-tests.yml');
    expect(changes).toContain('meter.eventTimeWindow: (unset) → day (the meter keeps one event per customer and day)');
    const file = parseTestFileText(text, 'x', 'yaml');
    expect(file.meter.eventTimeWindow).toBe('day');
    const errors = (d: Awaited<ReturnType<typeof checkStripeDrift>>) => d.plans.flatMap((p) => p.findings.filter((f) => f.level === 'error').map((f) => f.message));
    expect(errors(await checkStripeDrift(daily(), file))).toEqual([]);

    // A file written before the meter had a window, and a file that claims one the meter does not have.
    const without = parseTestFileText(text.replace(/^ *eventTimeWindow: day\n/m, ''), 'x', 'yaml');
    expect(errors(await checkStripeDrift(daily(), without)).join(' ')).toContain('time window: the meter keeps one event per customer and day (event_time_window), and the file has none');
    const plain = await checkStripeDrift(client(fakeCatalog([metered()])), file);
    expect(errors(plain).join(' ')).toContain('the file says the meter keeps one event per day, and the meter has no event_time_window');
    // Importing from the plain meter takes the setting out again.
    const back = mergeImport(text, await importStripePlans(client(fakeCatalog([metered()])), [{ plan: 'api', price: 'price_usage' }]), 'billing-tests.yml');
    expect(back.changes).toContain('meter.eventTimeWindow: day → (unset)');
    expect(parseTestFileText(back.text, 'x', 'yaml').meter.eventTimeWindow).toBeUndefined();
  });

  it('refuses prices it cannot import, and plans billing from different meters', async () => {
    const licensed = metered({ id: 'price_lic', recurring: { interval: 'month', usage_type: 'licensed', meter: null } });
    const other = metered({ id: 'price_other', recurring: { interval: 'month', usage_type: 'metered', meter: 'mtr_2' } });
    const f = fakeCatalog([metered(), licensed, other], [meter(), meter({ id: 'mtr_2', event_name: 'tokens' })]);
    await expect(importStripePlans(client(f), [{ plan: 'a', price: 'price_lic' }])).rejects.toThrow(/not a metered price/);
    await expect(importStripePlans(client(f), [{ plan: 'a', price: 'price_usage' }, { plan: 'b', price: 'price_other' }])).rejects.toThrow(/different event names/);
    await expect(importStripePlans(client(f), [{ plan: 'a', price: 'price_nope' }])).rejects.toThrow(/does not exist/);
  });
});

describe('kirbege import --from stripe (CLI)', () => {
  const run = async (args: string[], existing?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-import-'));
    const path = join(dir, 'billing-tests.yml');
    if (existing) writeFileSync(path, existing);
    const f = catalog();
    let out = '';
    const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { out += s; }, color: false, env: { STRIPE_SECRET_KEY: KEY }, fetch: f.fetch };
    const code = await main(['import', path, '--from', 'stripe', ...args], io);
    return { code, out, path, calls: f.calls };
  };

  it('creates the file, then drift passes against it', async () => {
    const r = await run(['--plan', 'api=price_usage', '--base-price', 'api=price_base']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('plan api: added from price_usage');
    expect(r.calls.every((c) => c.startsWith('GET '))).toBe(true);
    let out = '';
    const drift = await main(['drift', r.path, '--from', 'stripe'], { stdout: (s) => { out += s; }, stderr: (s) => { out += s; }, color: false, env: { STRIPE_SECRET_KEY: KEY }, fetch: catalog().fetch });
    expect(out).toContain('No drift');
    expect(drift).toBe(0);
  });

  it('names the next step for the file it changed: the scenarios to re-run when it has some, the check against Stripe when it has none', async () => {
    const tested = await run(['--plan', 'api=price_usage'], EXISTING);
    expect(tested.code).toBe(0);
    expect(tested.out).toContain(`run kirbege run ${tested.path}: scenarios that expected the old prices will now fail`);
    expect(tested.out).not.toContain('kirbege drift');
    // A config that only reconciles: the same file with its scenarios taken out.
    const reconciles = await run(['--plan', 'api=price_usage'], EXISTING.slice(0, EXISTING.indexOf('scenarios:')));
    expect(reconciles.code).toBe(0);
    expect(reconciles.out).toContain(`Review the change, then check it with kirbege drift ${reconciles.path} --from stripe.`);
    expect(reconciles.out).not.toContain('scenarios');
    // The count comes from the file as written, so the merge reports it.
    const imported = await importStripePlans(client(), [{ plan: 'api', price: 'price_usage' }]);
    expect(mergeImport(EXISTING, imported, 'f.yml').scenarios).toBe(1);
    expect(mergeImport(undefined, imported, 'f.yml').scenarios).toBe(0);
  });

  it('is the same command as `kirbege import --from stripe` and `kirbege drift --from stripe`', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-import-'));
    const path = join(dir, 'kirbege.yml');
    let out = '';
    const io = () => ({ stdout: (s: string) => { out += s; }, stderr: (s: string) => { out += s; }, color: false, env: { STRIPE_SECRET_KEY: KEY }, fetch: catalog().fetch });
    expect(await main(['import', path, '--from', 'stripe', '--plan', 'api=price_usage', '--base-price', 'api=price_base'], io())).toBe(0);
    expect(out).toContain('plan api: added from price_usage');
    expect(await main(['drift', path, '--from', 'stripe'], io())).toBe(0);
    expect(out).toContain('No drift');
    expect(await main(['import', path, '--from', 'lago', '--plan', 'api=x', '--base-price', 'api=price_base'], io())).toBe(2);
    expect(out).toContain('--base-price is for Stripe only');
  });

  it('after `kirbege init`, the import fills in what init left to fill in, and `assure` accepts the file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-init-import-'));
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      let out = '';
      const io = () => ({ stdout: (s: string) => { out += s; }, stderr: (s: string) => { out += s; }, color: false, env: { STRIPE_SECRET_KEY: KEY }, fetch: catalog().fetch });
      expect(await main(['init'], io())).toBe(0);
      expect(readFileSync('kirbege.yml', 'utf8').match(/# PLACEHOLDER/g)).toHaveLength(2);
      // The step init prints for Stripe.
      expect(await main(['import', 'kirbege.yml', '--from', 'stripe', '--plan', 'standard=price_usage'], io())).toBe(0);
      const text = readFileSync('kirbege.yml', 'utf8');
      expect(text).toContain('eventName: api_requests');
      expect(text).not.toContain('PLACEHOLDER');
      // The comments that are not marks stay.
      expect(text).toContain('# sum, count or last');
      // assure gets past the placeholder check, as far as the usage export that is not there yet.
      out = '';
      expect(await main(['assure', '--period', '2026-01'], io())).toBe(2);
      expect(out).not.toContain('left for you to fill in');
      expect(out).toMatch(/usage\.csv/);
    } finally {
      process.chdir(cwd);
    }
  });

  it('--dry-run prints the file and writes nothing', async () => {
    const r = await run(['--plan', 'api=price_usage', '--dry-run']);
    expect(r.out).toContain('includedUnits: 1000');
    expect(r.out).toContain('dry run');
    expect(existsSync(r.path)).toBe(false);
  });

  it('bad arguments exit 2 without writing', async () => {
    expect((await run(['--plan', 'api'])).out).toMatch(/expects name=price_/);
    const r = await run(['--plan', 'api=price_usage', '--base-price', 'other=price_base'], EXISTING);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/no --plan other=/);
    expect(readFileSync(r.path, 'utf8')).toBe(EXISTING);
  });
});
