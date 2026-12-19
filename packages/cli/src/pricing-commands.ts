/**
 * `kirbege drift` and `kirbege import` for any provider with a price reader: Stripe, Metronome (rate cards)
 * and Lago (plans). Read-only: every request is a GET or one of Metronome's named pricing queries.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import type { Command } from 'commander';
import { ConfigError, formatDrift, providerName, loadTestFile, mergePlans, type DriftResult } from '@kirbege/core';
import { checkMetronomeDrift, importMetronomePlan } from '@kirbege/metronome';
import { checkLagoDrift, importLagoPlan } from '@kirbege/providers';
import { checkStripeDrift, importStripePlans, mergeImport, parseImportArg, StripeImportError, type ImportSpec, type PayloadKeys } from '@kirbege/stripe';
import { makeMetronomeClient, makeStripeClient } from './assure.js';
import { PROVIDERS } from './providers.js';
import { EXIT, type Io, nowOf } from './io.js';

export const PRICE_PROVIDERS = ['stripe', 'metronome', 'lago'] as const;
type PriceProvider = (typeof PRICE_PROVIDERS)[number];

function providerOf(from: string | undefined, file: { meter: { profile?: string } }): PriceProvider {
  const p = from ?? file.meter.profile ?? 'stripe';
  if (!(PRICE_PROVIDERS as readonly string[]).includes(p)) throw new ConfigError(`--from must be one of ${PRICE_PROVIDERS.join(', ')} (prices are not read from ${p} yet)`);
  return p as PriceProvider;
}

const metronome = (io: Io, allowLiveRead: boolean) => makeMetronomeClient(io, allowLiveRead);
const lago = (io: Io, allowLiveRead: boolean) => PROVIDERS.lago.client!(io.env ?? process.env, { ...(io.providerFetch ? { fetch: io.providerFetch } : {}), allowLiveRead });

export function registerPricingCommands(program: Command, io: Io, defaultConfig: string, setCode: (c: number) => void): void {
  program
    .command('drift')
    .description('Check that the prices your plans link to (in Stripe, Metronome or Lago) still charge what the config says, at every tier boundary. Read-only')
    .argument('[file]', 'config with the plans', defaultConfig)
    .option('--from <provider>', `${PRICE_PROVIDERS.join(', ')} (default: meter.profile)`)
    .option('--plan <names...>', 'check only these plans')
    .option('--at <iso>', 'Metronome: the rates in force at this time (default: now)')
    .option('--json', 'print the result as JSON')
    .option('--allow-live-read', 'consent to read a live account, read-only (Stripe needs a restricted rk_live_ key)')
    .action(async (path: string, opts: DriftOptions) => { setCode(await runDrift(path, opts, io)); });

  program
    .command('import')
    .description('Write plans into the config from Stripe prices, Metronome rate cards or Lago plans. Read-only against the provider')
    .argument('[file]', 'config to write the plans into (Stripe: created if missing)', defaultConfig)
    .requiredOption('--from <provider>', PRICE_PROVIDERS.join(', '))
    .requiredOption('--plan <name=ref...>', 'Stripe: name=price_... or name=<lookup key>. Metronome: name=<rate card id>:<product id>. Lago: name=<plan code>[:<billable metric code>]')
    .option('--base-price <name=price...>', 'Stripe: the flat recurring price charging a plan\'s base fee, name=price_...')
    .option('--at <iso>', 'Metronome: the rates in force at this time (default: now)')
    .option('--dry-run', 'print the resulting file instead of writing it')
    .option('--allow-live-read', 'consent to read a live account, read-only (Stripe needs a restricted rk_live_ key)')
    .action(async (path: string, opts: { from: string; plan: string[]; basePrice?: string[]; at?: string; dryRun?: boolean; allowLiveRead?: boolean }) => {
      if (opts.from === 'stripe') { await importFromStripe(path, opts, io); return; }
      if (opts.basePrice) throw new ConfigError('--base-price is for Stripe only');
      if (opts.from !== 'metronome' && opts.from !== 'lago') throw new ConfigError(`--from must be one of ${PRICE_PROVIDERS.join(', ')}`);
      if (!existsSync(path)) throw new ConfigError(`There is no ${path} here. Create one with \`npx kirbege init\` first.`);
      const imported: Record<string, Record<string, unknown>> = {};
      for (const arg of opts.plan) {
        const m = /^([^=]+)=(.+)$/.exec(arg);
        if (!m) throw new ConfigError(`--plan ${arg}: expected name=${opts.from === 'metronome' ? '<rate card id>:<product id>' : '<plan code>[:<billable metric>]'}`);
        const [, name, ref] = m as unknown as [string, string, string];
        const [a, b] = ref.split(':');
        if (opts.from === 'metronome' && (!a || !b)) throw new ConfigError(`--plan ${arg}: Metronome needs <rate card id>:<product id>`);
        try {
          imported[name] = opts.from === 'metronome'
            ? await importMetronomePlan(metronome(io, Boolean(opts.allowLiveRead)), a!, b!, opts.at ?? nowOf(io).toISOString())
            : await importLagoPlan(lago(io, Boolean(opts.allowLiveRead)), a!, b);
        } catch (err) {
          // A price Kirbege cannot express, or one that is missing: say so plainly. API and safety errors pass.
          if (err instanceof Error && err.constructor === Error) throw new ConfigError(`--plan ${arg}: ${err.message}`);
          throw err;
        }
      }
      const r = mergePlans(readFileSync(path, 'utf8'), path, imported, opts.from === 'metronome' ? 'Metronome' : 'Lago');
      if (opts.dryRun) io.stdout(r.text);
      else writeFileSync(path, r.text);
      io.stderr(`${r.changes.join('\n')}\n${opts.dryRun ? '(dry run: nothing written)' : `Wrote ${path}.`} Check it with \`kirbege drift --from ${opts.from}\`.\n`);
    });
}

export interface DriftOptions { from?: string; plan?: string[]; at?: string; json?: boolean; allowLiveRead?: boolean }

/** `kirbege drift`: resolves to the exit code. */
export async function runDrift(path: string, opts: DriftOptions, io: Io): Promise<number> {
  // A Stripe meter's payload keys can be set per eventsFile; drift checks each meter with the keys the files use.
  const payloadKeys: PayloadKeys[] = [];
  const file = loadTestFile(path, {
    recordingsOptional: true,
    onEventsFile: (spec) => {
      const keys = { customerKey: spec.customerKey ?? 'stripe_customer_id', valueKey: spec.valueKey ?? 'value', source: `eventsFile ${spec.path}` };
      if (!payloadKeys.some((k) => k.customerKey === keys.customerKey && k.valueKey === keys.valueKey)) payloadKeys.push(keys);
    },
  });
  for (const p of opts.plan ?? []) if (!(p in file.plans)) throw new ConfigError(`Unknown plan "${p}". Defined plans: ${Object.keys(file.plans).join(', ')}`);
  const provider = providerOf(opts.from, file);
  const plans = opts.plan ? { plans: opts.plan } : {};
  let result: DriftResult;
  try {
    if (provider === 'stripe') result = await checkStripeDrift(makeStripeClient(io, Boolean(opts.allowLiveRead)), file, { payloadKeys, ...plans });
    else if (provider === 'metronome') result = await checkMetronomeDrift(metronome(io, Boolean(opts.allowLiveRead)), file, { at: opts.at ?? nowOf(io).toISOString(), ...plans });
    else result = await checkLagoDrift(lago(io, Boolean(opts.allowLiveRead)), file, plans);
  } catch (err) {
    if (err instanceof Error && /No plan is linked/.test(err.message)) throw new ConfigError(err.message);
    throw err;
  }
  io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatDrift(result, providerName(provider)));
  return result.ok ? EXIT.ok : EXIT.failed;
}

/** `kirbege import --from stripe`: creates the file if it is missing. */
export async function importFromStripe(file: string, opts: { plan: string[]; basePrice?: string[]; dryRun?: boolean; allowLiveRead?: boolean }, io: Io): Promise<void> {
  const specs: ImportSpec[] = opts.plan.map((a) => { const { plan, ref } = parseImportArg(a, '--plan'); return { plan, ...ref }; });
  for (const a of opts.basePrice ?? []) {
    const { plan, ref } = parseImportArg(a, '--base-price');
    const spec = specs.find((s) => s.plan === plan);
    if (!spec) throw new StripeImportError(`--base-price ${plan}: no --plan ${plan}=...`);
    if (!ref.price) throw new StripeImportError(`--base-price ${plan}: give the price ID (price_...)`);
    spec.basePrice = ref.price;
  }
  const client = makeStripeClient(io, Boolean(opts.allowLiveRead));
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  const imported = await importStripePlans(client, specs);
  const merged = mergeImport(existing, imported, file);
  if (opts.dryRun) {
    io.stdout(merged.text);
    io.stderr(`${merged.changes.join('\n')}\n(dry run: ${file} not written)\n`);
    return;
  }
  writeFileSync(file, merged.text);
  io.stdout(`${merged.changes.join('\n')}\n`);
  io.stdout(existing === undefined
    ? `\nNext: run your app's tests under kirbege record --config ${file} and assert what each customer should owe (POST /__kirbege/expect), or add scenarios to the file.\n`
    // A config that only reconciles has no scenario for a new price to fail: its next step is the check against Stripe.
    : merged.scenarios > 0
      ? `\nReview the change, then run kirbege run ${file}: scenarios that expected the old prices will now fail.\n`
      : `\nReview the change, then check it with kirbege drift ${file} --from stripe.\n`);
}
