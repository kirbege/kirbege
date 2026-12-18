/**
 * `kirbege customers`: the customer map, suggested from what the provider holds. With --from alone it finds which
 * field on the provider's customers holds the customer IDs of your ledger (the map `assure` reads); with --to as well
 * it pairs the customers of two providers (the map `migrate compare` reads). Reads customers with GET only; prints
 * field names, counts and IDs, never emails or names.
 */
import { writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Command } from 'commander';
import { ConfigError, formatCustomerCsv, formatCustomerSuggestion, formatPairing, loadTestFile, pairCustomers, pairingCsv, parseLedger, PROVIDER_NAMES, resolvePeriod, suggestCustomerMapping, type ProviderCustomer } from '@kirbege/core';
import { listMetronomeCustomersForMapping } from '@kirbege/metronome';
import { listStripeCustomersForMapping } from '@kirbege/stripe';
import { makeMetronomeClient, makeStripeClient } from './assure.js';
import { EXIT, readText, type Io, nowOf } from './io.js';
import { monthlyFiles } from './monthly-files.js';

interface Opts { config: string; from?: string; to?: string; by?: string; includeUnpaired?: boolean; period?: string; output?: string; allowLiveRead?: boolean }

/** --from and --to: the customers of two providers, paired by the field that matches most of them. */
async function pairProviders(opts: Opts & { from: string; to: string }, io: Io, setCode: (c: number) => void): Promise<void> {
  const LISTED = ['stripe', 'metronome'];
  for (const side of [opts.from, opts.to]) {
    if (!LISTED.includes(side)) throw new ConfigError(`${side}: customers can be listed from stripe and metronome. Lago, Orb, OpenMeter, Polar and Chargebee keep your own customer IDs, so write the map with those (customer,from,to).`);
  }
  if (opts.from === opts.to) throw new ConfigError('--from and --to are the same provider');
  let fromField: string | undefined, toField: string | undefined;
  if (opts.by) {
    const m = /^([^=]+)=([^=]+)$/.exec(opts.by);
    if (!m) throw new ConfigError('--by is <from field>=<to field>, for example metadata.account_id=ingest_alias');
    [fromField, toField] = [m[1]!.trim(), m[2]!.trim()];
  }
  const list = async (p: string): Promise<ProviderCustomer[]> => {
    if (p === 'stripe') return listStripeCustomersForMapping(makeStripeClient(io, Boolean(opts.allowLiveRead)));
    io.stderr('Reading Metronome customers, read-only (Kirbege cannot tell a sandbox token from a production one).\n');
    return listMetronomeCustomersForMapping(makeMetronomeClient(io, Boolean(opts.allowLiveRead)));
  };
  const pairing = pairCustomers(await list(opts.from), await list(opts.to), { ...(fromField ? { fromField } : {}), ...(toField ? { toField } : {}) });
  io.stdout(formatPairing(pairing, PROVIDER_NAMES[opts.from] ?? opts.from, PROVIDER_NAMES[opts.to] ?? opts.to));
  if (!pairing.best) { setCode(EXIT.failed); return; }
  const output = opts.output ?? 'migration-map.csv';
  writeFileSync(output, pairingCsv(pairing, { includeUnpaired: Boolean(opts.includeUnpaired) }));
  io.stdout(`Map written to ${output}${opts.includeUnpaired ? ', with customers on one side only' : ''}. Next: kirbege migrate compare --from ${opts.from} --to ${opts.to} --map ${output}\n`);
  setCode(EXIT.ok);
}

export function registerCustomersCommand(program: Command, io: Io, defaultConfig: string, setCode: (c: number) => void): void {
  program
    .command('customers')
    .description('The customer map, suggested from what the provider holds. With --from: which field on the provider\'s customers (metadata, email, ingest alias, ...) holds your ledger\'s customer IDs, for assure. With --from and --to: the customers of two providers paired, for migrate compare. Read-only')
    .argument('[ledger]', 'your usage export (default: assure.ledger); not read with --to')
    .option('-c, --config <file>', 'config', defaultConfig)
    .option('--from <provider>', 'stripe or metronome (default: meter.profile)')
    .option('--to <provider>', 'the provider you are moving to (stripe or metronome): pair its customers with those of --from')
    .option('--by <fields>', 'with --to: the fields to pair by, <from field>=<to field> (e.g. metadata.account_id=ingest_alias); default: the pair with the most matches')
    .option('--include-unpaired', 'with --to: also list customers found on one side only, with the other side empty')
    .option('--period <period>', 'for a ledger path with {month} (default: assure.period, else last-month)')
    .option('-o, --output <file>', 'write the map as CSV (with --to the default is migration-map.csv)')
    .option('--allow-live-read', 'consent to read a live account, read-only')
    .action(async (ledgerArg: string | undefined, opts: Opts) => {
      if (opts.to !== undefined) {
        if (!opts.from) throw new ConfigError('--to pairs two providers: name the old one with --from');
        return pairProviders({ ...opts, from: opts.from, to: opts.to }, io, setCode);
      }
      if (opts.by || opts.includeUnpaired) throw new ConfigError('--by and --include-unpaired pair two providers: add --to <provider>');
      const file = loadTestFile(opts.config, { recordingsOptional: true });
      const provider = opts.from ?? file.meter.profile ?? 'stripe';
      if (provider !== 'stripe' && provider !== 'metronome') {
        throw new ConfigError(`${provider} keeps your own customer IDs (Lago external_id, Orb external_customer_id, ...), so no map is needed. Suggestions are for stripe and metronome.`);
      }
      const a = file.assure ?? {};
      const spec = opts.period ?? a.period ?? 'last-month';
      const rel = (p: string) => (isAbsolute(p) ? p : join(dirname(opts.config), p));
      const paths = ledgerArg ? [ledgerArg] : a.ledger ? monthlyFiles(rel(a.ledger), resolvePeriod(spec, nowOf(io)), nowOf(io), { option: 'the ledger argument' }) : [];
      if (paths.length === 0) throw new ConfigError('Which ledger? Pass the file, or set assure.ledger in the config');
      const ids = [...new Set(paths.flatMap((path) => parseLedger(readText(path), basename(path), file.ledgerColumns ? { columns: file.ledgerColumns } : {}).map((r) => r.customer)))];
      let list: ProviderCustomer[];
      if (provider === 'stripe') list = await listStripeCustomersForMapping(makeStripeClient(io, Boolean(opts.allowLiveRead)));
      else list = await listMetronomeCustomersForMapping(makeMetronomeClient(io, Boolean(opts.allowLiveRead)));
      const s = suggestCustomerMapping(ids, list);
      const name = provider === 'stripe' ? 'Stripe' : 'Metronome';
      io.stdout(formatCustomerSuggestion(s, name));
      const best = s.best?.field;
      if (best && provider === 'stripe' && best.startsWith('metadata.')) {
        io.stdout(`\nStripe can map through it directly. In kirbege.yml:\n  assure:\n    customers: { stripeMetadata: ${best.slice('metadata.'.length)} }\n`);
      } else if (best && provider === 'metronome' && best === 'ingest_alias') {
        io.stdout('\nNo map needed: Kirbege finds Metronome customers by ingest alias.\n');
      } else if (best === 'id') {
        io.stdout(`\nYour ledger already uses ${name}'s customer IDs: no map needed.\n`);
      } else if (best) {
        io.stdout(`\n${opts.output ? `Map written to ${opts.output}.` : 'Write the map with -o customers.csv,'} then set assure.customers: { file: ${opts.output ?? 'customers.csv'} }.\n`);
      }
      if (opts.output && s.map.length) writeFileSync(opts.output, formatCustomerCsv(['customer', `${provider}_customer_id`], s.map));
      setCode(s.best && s.unmatched.length === 0 ? EXIT.ok : EXIT.failed);
    });
}
