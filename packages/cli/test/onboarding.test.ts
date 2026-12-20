import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadTestFile, type AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';
import { fakeCatalog, KEY, metered } from '../../stripe/test/fake-catalog.js';
import type { FetchLike } from '../../stripe/src/index.js';

const EX = join(__dirname, '../../../examples/revenue-assurance');
const CONFIG = join(EX, 'kirbege.yml');
const dir = mkdtempSync(join(tmpdir(), 'kirbege-onboarding-'));
const NOW = () => new Date('2026-02-03T09:00:00Z');

/** Standard error without the line that says why a run ended with 1 (it has a test of its own, in assure.test.ts). */
const said = (err: string) => err.replace(/^Exit code 1: .*\n/gm, '');
async function cli(args: string[], extra: Record<string, unknown> = {}) {
  let out = '';
  let err = '';
  const code = await main(args, { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, color: false, now: NOW, ...extra });
  return { code, out, err };
}

// The example's usage under the application's own account IDs instead of Stripe's.
const APP = { cus_acme: 'acct_acme', cus_bolt: 'acct_bolt', cus_cove: 'acct_cove' } as Record<string, string>;
const appLedger = join(dir, 'ledger.csv');
writeFileSync(appLedger, `${readFileSync(join(EX, 'ledger.csv'), 'utf8').replace(/cus_(acme|bolt|cove)/g, (m) => APP[m]!)}evt_9,acct_dune,700,2026-01-20T00:00:00Z,true\n`);

describe('assure from the config file', () => {
  it('runs with no flags at all', async () => {
    const r = await cli(['assure', '-c', CONFIG, '--json']);
    expect(said(r.err)).toBe('');
    expect(r.code).toBe(1); // failOn: confirmed, and three findings are confirmed
    // Why it ends with 1 is said in words, apart from the report: a first run otherwise reads as a crash.
    // One of the four findings is below the bar, and the line says how many of all it counts.
    expect(r.err).toBe('Exit code 1: 3 of the 4 open findings are of confirmed confidence (failOn: confirmed). The run itself completed. failOn in kirbege.yml, or --fail-on, sets what ends a run with 1.\n');
    // With every open finding at or above the bar there is no "of the": the count is the whole.
    const potential = await cli(['assure', '-c', CONFIG, '--json', '--fail-on', 'potential']);
    expect(potential.err).toMatch(/^Exit code 1: 4 open findings of at least potential confidence \(failOn: potential\)\./);
    expect(await cli(['assure', '-c', CONFIG, '--json', '--fail-on', 'never'])).toMatchObject({ code: 0, err: '' });
    const report = JSON.parse(r.out) as AssuranceReport;
    expect(report.period).toEqual({ start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' });
    expect(report.summary).toMatchObject({ discrepancies: 4, confirmedUnderBilledMinor: 30000, confirmedOverBilledMinor: 12000 });
  });

  it('flags override the file', async () => {
    expect((await cli(['assure', '-c', CONFIG, '--fail-on', 'never'])).code).toBe(0);
    const r = await cli(['assure', '-c', CONFIG, '--period', '2025-12', '--json']);
    expect((JSON.parse(r.out) as AssuranceReport).period.start).toBe('2025-12-01T00:00:00Z');
  });

  it('--period last-month is relative to today', async () => {
    const r = await cli(['assure', '-c', CONFIG, '--period', 'last-month', '--json', '--fail-on', 'never']);
    expect((JSON.parse(r.out) as AssuranceReport).period).toEqual({ start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' });
  });

  it('says clearly what is missing', async () => {
    const bare = join(dir, 'bare.yml');
    writeFileSync(bare, readFileSync(join(EX, 'billing.yml'), 'utf8'));
    const noLedger = await cli(['assure', '-c', bare, '--period', '2026-01']);
    expect(noLedger.code).toBe(2);
    expect(noLedger.err).toMatch(/No usage export: pass --ledger, or set assure.ledger/);
    const noPeriod = await cli(['assure', '-c', bare, '--ledger', appLedger]);
    expect(noPeriod.err).toMatch(/No period: pass --period last-month/);
    const both = await cli(['assure', '-c', bare, '--ledger', appLedger, '--period', '2026-01', '--start', '2026-01-01T00:00:00Z', '--end', '2026-02-01T00:00:00Z']);
    expect(both.err).toMatch(/use --period or --start and --end, not both/);
  });
});

describe('customer mapping', () => {
  it('compares in your customer IDs through a CSV map, and reports customers missing from it', async () => {
    const map = join(dir, 'customers.csv');
    writeFileSync(map, 'account_id,stripe_customer_id\nacct_acme,cus_acme\nacct_bolt,cus_bolt\nacct_cove,cus_cove\n');
    const r = await cli(['assure', '-c', CONFIG, '--ledger', appLedger, '--customer-map', map, '--json']);
    const report = JSON.parse(r.out) as AssuranceReport;
    expect(report.discrepancies.map((d) => [d.customer, d.category, d.confidence])).toEqual([
      ['acct_acme', 'missing_usage', 'confirmed'],
      ['acct_bolt', 'duplicate_usage', 'potential'],
      ['acct_bolt', 'pricing', 'confirmed'],
      ['acct_cove', 'delayed_usage', 'confirmed'],
      ['acct_dune', 'unmapped_customer', 'investigate'],
    ]);
    // The same money as with Stripe's IDs: the mapping changes the names, not the numbers.
    expect(report.summary).toMatchObject({ confirmedUnderBilledMinor: 30000, confirmedOverBilledMinor: 12000 });
    // An account listed with no provider ID, as an export of the pairs from a database writes one that is not billed,
    // does not stop the run: it reads as a customer missing from the map, and the report says the map held it so.
    writeFileSync(map, 'account_id,stripe_customer_id\nacct_acme,cus_acme\nacct_bolt,cus_bolt\nacct_cove,cus_cove\nacct_dune,\n');
    const blank = await cli(['assure', '-c', CONFIG, '--ledger', appLedger, '--customer-map', map, '--json']);
    const withBlank = JSON.parse(blank.out) as AssuranceReport;
    expect(withBlank.discrepancies.map((d) => [d.customer, d.category, d.confidence])).toEqual(report.discrepancies.map((d) => [d.customer, d.category, d.confidence]));
    expect(withBlank.summary).toEqual(report.summary);
    expect(withBlank.warnings.join('\n')).toContain('1 customer in customers.csv has no provider ID (acct_dune): any usage of theirs is reported as having no billing customer, to investigate');
  });

  it('without a map, says your IDs do not look like Stripe\'s', async () => {
    const r = await cli(['ledger', 'check', appLedger, '-c', CONFIG.replace('kirbege.yml', 'missing.yml')]);
    expect(r.code).toBe(2); // a config that was asked for and does not exist
    const stripeConfig = join(dir, 'stripe.yml');
    writeFileSync(stripeConfig, `${readFileSync(join(EX, 'billing.yml'), 'utf8')}assure:\n  usage: stripe\n`);
    const c = await cli(['ledger', 'check', appLedger, '-c', stripeConfig]);
    expect(c.out).toContain('do not look like Stripe customer IDs');
  });

  it('reads the mapping from a metadata key on the Stripe customers (GET only)', async () => {
    const config = join(dir, 'linked.yml');
    writeFileSync(config, readFileSync(join(EX, 'billing.yml'), 'utf8').replace('usage:\n      type: graduated', 'stripe: { price: price_usage }\n    usage:\n      type: graduated'));
    const methods: string[] = [];
    const catalog = fakeCatalog([metered()]).fetch;
    const counted: Record<string, number> = { cus_acme: 1300, cus_bolt: 2200, cus_cove: 1200 };
    const fetch: FetchLike = async (url, init) => {
      methods.push(init.method);
      const u = new URL(url);
      const ok = (b: unknown) => ({ status: 200, text: async () => JSON.stringify(b) });
      if (u.pathname === '/v1/customers') {
        const all = Object.entries(APP).map(([id, app]) => ({ id, object: 'customer', email: `${app}@example.com`, metadata: { app_account: app } }));
        const page = u.searchParams.get('starting_after') ? all.slice(2) : all.slice(0, 2);
        return ok({ object: 'list', data: page, has_more: !u.searchParams.get('starting_after') });
      }
      if (u.pathname.endsWith('/event_summaries')) {
        const c = u.searchParams.get('customer')!;
        return ok({ object: 'list', data: [{ id: `s_${c}`, aggregated_value: counted[c] ?? 0 }], has_more: false });
      }
      return catalog(url, init);
    };
    const r = await cli(['assure', '-c', config, '--ledger', appLedger, '--period', '2026-01', '--recording', join(EX, 'recording.jsonl'),
      '--usage-from', 'stripe', '--stripe-customer-metadata', 'app_account', '--json'], { env: { STRIPE_SECRET_KEY: KEY }, fetch });
    expect(said(r.err)).toBe('');
    const report = JSON.parse(r.out) as AssuranceReport;
    expect(report.discrepancies.map((d) => [d.customer, d.category, d.confidence])).toEqual([
      ['acct_acme', 'missing_usage', 'potential'], // no invoices were read
      ['acct_bolt', 'duplicate_usage', 'potential'],
      ['acct_cove', 'delayed_usage', 'potential'],
      ['acct_dune', 'unmapped_customer', 'investigate'],
    ]);
    expect(report.discrepancies[3]!.title).toContain('no Stripe customer in Stripe customer metadata "app_account"');
    expect(r.out).not.toContain('@example.com'); // customer emails are read but never kept
    expect(new Set(methods)).toEqual(new Set(['GET']));
  });
});

describe('kirbege ledger check', () => {
  it('passes the example, using the config for the file, the period and the recording', async () => {
    const r = await cli(['ledger', 'check', '-c', CONFIG]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Columns: customer ← customer, quantity ← quantity, timestamp ← timestamp, id ← id, billable ← billable');
    expect(r.out).toContain('Matched to the recording: 86% of ledger IDs were sent');
    expect(r.out).toContain('✓ Ready');
  });

  it('fails a broken export with exit code 1', async () => {
    const bad = join(dir, 'bad.csv');
    writeFileSync(bad, 'user_id,units,created_at\nu1,ten,2026-01-02 10:00:00\n');
    const r2 = await cli(['ledger', 'check', bad, '--period', '2026-01']);
    expect(r2.code).toBe(1);
    expect(r2.out).toContain('✗ 1 row has a quantity that is not a plain decimal number');
    expect(r2.out).toContain('✗ 1 timestamp has no timezone');
  });
});

describe('kirbege init', () => {
  it('asks a few questions and writes a kirbege.yml that assure reads', async () => {
    const { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync } = await import('node:fs');
    const work = mkdtempSync(join(tmpdir(), 'init-'));
    const cwd = process.cwd();
    process.chdir(work);
    try {
      const answers = ['metronome', 'exports/usage.csv', 'tokens', 'map:customers.csv'];
      const asked: string[] = [];
      const r = await cli(['init'], { prompt: async (q: string) => { asked.push(q); return answers.shift()!; } });
      expect(r.code).toBe(0);
      expect(asked[0]).toMatch(/Billing provider/);
      const text = readFileSync('kirbege.yml', 'utf8');
      expect(text).toContain('profile: metronome');
      expect(text).toContain('unit: tokens');
      expect(text).toContain('ledger: exports/usage.csv');
      expect(text).toContain('customers: { file: customers.csv }');
      expect(text).toContain('usage: metronome');
      // The plan's Metronome IDs are written as lines to fill in: commented, since a placeholder is no UUID and would
      // not load. Filled in and uncommented, they load as the plan's link.
      expect(text).toContain('    # metronome:\n    #   billableMetric: 00000000-0000-0000-0000-000000000000');
      const filled = text.replace('    # metronome:', '    metronome:')
        .replace('    #   billableMetric: 00000000-0000-0000-0000-000000000000', '      billableMetric: 6c1b1b9e-2f4d-4b7a-8e3c-9a0d5f1e7b21')
        .replace('    #   product: 00000000-0000-0000-0000-000000000000', '      product: 0a9d2f7c-5e8b-4c1a-b6d3-2f7e9c4a8d10');
      writeFileSync('filled.yml', filled);
      expect(loadTestFile('filled.yml', { recordingsOptional: true }).plans.standard?.metronome).toEqual({ billableMetric: '6c1b1b9e-2f4d-4b7a-8e3c-9a0d5f1e7b21', product: '0a9d2f7c-5e8b-4c1a-b6d3-2f7e9c4a8d10' });
      expect(text).toMatch(/^ {2}failOn: confirmed$/m);
      // Why a run with over-billing in it can still end with 0 is said where the setting is written.
      expect(text).toContain('Over-billing read from Metronome is at most potential');
      // Consent to read live data is not written for the user: the line is there, commented out.
      expect(text).toMatch(/^ {2}# allowLiveRead: true/m);
      expect(text).not.toMatch(/^ {2}allowLiveRead/m);
      expect(r.out).toContain('Remove the "#" before allowLiveRead in kirbege.yml first');
      // The comment beside the line reads true before and after consent is given.
      expect(text).toMatch(/# allowLiveRead: true +# your consent to reading Metronome, read-only: given once this line has no leading "#"/);
      expect(text).not.toMatch(/uncomment/i);
      expect(r.out).toContain('https://kirbege.com/docs/reconcile/#files');
      expect(r.out).toContain('npx kirbege ledger check');
      // Not marked PLACEHOLDER, and still the user's to set: the month and their own column names.
      expect(r.out).toContain('Also yours to set in kirbege.yml: assure.period (written as last-month; init --period 2026-03 writes another), and ledgerColumns when your usage has its own column names');
      // With no export yet, the shortest way to one: totals summed in the database, once the columns are named.
      expect(r.out).toContain('No export yet? Fill in ledgerColumns in kirbege.yml (and assure.period: the export reads both), then: npx kirbege ledger export --table <table> --totals');
      expect(text).toContain('# ledgerColumns: { customer: customer_id, quantity: quantity, timestamp: created_at, id: event_id }');
      // What a first export from a database trips on: which variable holds the connection string, and the rows not billed.
      expect(r.out).toContain('(the connection string is read from KIRBEGE_DATABASE_URL; held in another variable: --database-url-env DATABASE_URL)');
      expect(text).toContain('# A true/false column that marks usage you do not bill is read with one more line there: billable: not(is_internal)');
      // init names the map's file and does not write it: it says so, with where the file is described.
      expect(r.out).toContain("and write customers.csv, which init does not: your customer IDs beside Metronome's. https://kirbege.com/guides/map-customer-ids/#file");
      // The values init leaves for a person are refused by line, so a made-up price never prices a real run.
      const refused = await cli(['assure']);
      expect(refused.code).toBe(2);
      expect(refused.err).toMatch(/line 4: eventName: your_event_name/);
      expect(refused.err).toMatch(/line \d+: usage: \{ type: per_unit, unitPrice: "0\.01" \}/);
      // The check of the export says so too, so the run is not where a new user finds out.
      mkdirSync('exports');
      writeFileSync('exports/usage.csv', 'customer,quantity,timestamp,id\ncus_1,5,2026-01-10T00:00:00Z,e1\n');
      writeFileSync('customers.csv', 'customer,provider_customer_id\ncus_1,m_1\n');
      const checked = await cli(['ledger', 'check']);
      expect(checked.err).toBe('! kirbege.yml still has 2 values `kirbege init` left for you to fill in (line 4, 12): `kirbege assure` does not run until they are set.\n');
      rmSync('exports', { recursive: true });
      rmSync('customers.csv');
      // One value set and its comment left behind: only the other is still refused.
      writeFileSync('kirbege.yml', text.replace('your_event_name', 'tokens_used'));
      const half = await cli(['assure']);
      expect(half.code).toBe(2);
      expect(half.err).not.toMatch(/eventName/);
      expect(half.err).toMatch(/line 12: usage: \{ type: per_unit, unitPrice: "0\.01" \}/);
      expect(half.err).toContain('If your price really is 0.01, delete its "# PLACEHOLDER" comment.');
      // Both set, both comments left: a comment is only a comment, and assure gets as far as the missing export.
      writeFileSync('kirbege.yml', text.replace('your_event_name', 'tokens_used').replace('unitPrice: "0.01"', 'unitPrice: "0.00001"'));
      expect(readFileSync('kirbege.yml', 'utf8').match(/# PLACEHOLDER/g)).toHaveLength(2);
      expect((await cli(['assure'])).err).toMatch(/exports\/usage\.csv/);
      // A price that really is 0.01 runs once its comment is deleted.
      writeFileSync('kirbege.yml', text.replace('your_event_name', 'tokens_used').replace(/\s*# PLACEHOLDER[^\n]*/g, ''));
      const run = await cli(['assure']);
      expect(run.err).toMatch(/exports\/usage\.csv/);
      expect((await cli(['init'])).code).toBe(2); // will not overwrite
      expect(existsSync('billing-tests.yml')).toBe(false);
    } finally {
      process.chdir(cwd);
    }
  });

  it('without a terminal, takes flags; with a file name, writes starter test scenarios as before', async () => {
    const { mkdtempSync, readFileSync } = await import('node:fs');
    const work = mkdtempSync(join(tmpdir(), 'init2-'));
    const cwd = process.cwd();
    process.chdir(work);
    try {
      expect((await cli(['init', '--provider', 'orb', '--unit', 'API calls'])).code).toBe(0);
      const orb = readFileSync('kirbege.yml', 'utf8');
      // Orb is read directly now: the plan says where Orb counts its usage.
      expect(orb).toContain('  usage: orb ');
      expect(orb).toContain('    orb: { billableMetric: your_id }');
      expect(orb).toContain('  profile: orb');
      // Nothing read from Orb is confirmed: a job that fails only on confirmed findings would never fail.
      expect(orb).toMatch(/^ {2}failOn: potential +# nothing read from Orb is confirmed yet: docs\/providers\.md$/m);
      const chargebee = await cli(['init', '--provider', 'chargebee', '--force']);
      expect(chargebee.out).toContain('set CHARGEBEE_API_KEY and CHARGEBEE_SITE');
      expect(readFileSync('kirbege.yml', 'utf8')).not.toContain('profile:'); // no known event rules for Chargebee
      expect((await cli(['init', '--provider', 'paddle', '--force'])).err).toContain('--provider must be one of stripe, metronome, lago, orb, openmeter, polar, chargebee');
      // The month, as a flag: written as assure.period, and checked as assure reads it.
      const march = await cli(['init', '--provider', 'stripe', '--period', '2026-03', '--force']);
      expect(march.code).toBe(0);
      expect(readFileSync('kirbege.yml', 'utf8')).toMatch(/^ {2}period: 2026-03$/m);
      expect(march.out).toContain('(assure.period is 2026-03)');
      const typo = await cli(['init', '--provider', 'stripe', '--period', '2026-13', '--force']);
      expect(typo.code).toBe(2);
      expect(typo.err).toContain('no such month');
      expect((await cli(['init', 'tests.yml'])).code).toBe(0);
      expect(readFileSync('tests.yml', 'utf8')).toContain('scenarios:');
    } finally {
      process.chdir(cwd);
    }
  });
});
