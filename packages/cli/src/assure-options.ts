/**
 * Every `kirbege assure` option in one table: its flag, its help, and where it can live in the config's
 * `assure:` section. The command's flags (cli.ts) and the merging of flags with the config (assure.ts) are both
 * built from it, and a test checks it against the config schema, so an option cannot be half-added.
 */
import { Option } from 'commander';
import type { Confidence } from '@kirbege/core';
import { GENERIC_PROVIDERS, type GenericProvider } from './providers.js';

/**
 * Where an option's value can also come from in `assure:`:
 * - `path`: the same key, a path relative to the config file;
 * - `value`: the same key, used as written;
 * - `switch`: the same key, true on either side turns it on;
 * - `amount`: the same key, a number or a decimal string, kept as a string (never a float);
 * - `source`: through `assure.usage` / `assure.invoices` (stripe, metronome, a provider, or `{ file }`);
 * - `customers`: through `assure.customers` (`{ file }` or `{ stripeMetadata }`);
 * - `cli`: the command line only.
 */
export type ConfigKind = 'path' | 'value' | 'switch' | 'amount' | 'source' | 'customers' | 'cli';

export interface OptionSpec {
  /** Commander's flag syntax, e.g. `--ledger <file>`. Its attribute name must be the table key. */
  flag: string;
  help: string;
  config: ConfigKind;
  /** Listed under "Less common options" instead of the main list. */
  hidden?: boolean;
  choices?: readonly string[];
  /** Used when neither the command line nor the config sets it. */
  fallback?: string;
}

export const ASSURE_OPTIONS = {
  config: { flag: '-c, --config <file>', help: 'file with the meter, plans and an optional assure: section', config: 'cli' },
  ledger: { flag: '--ledger <file>', help: 'usage exported from your app: CSV or tab-separated with a header, or JSON Lines (customer, quantity, timestamp; optional id, billable; other names via ledgerColumns)', config: 'path' },
  period: { flag: '--period <period>', help: 'closing (the month whose invoice closes next), last-month, this-month, yesterday, today, 2026-01, 2026-01-15, or 2026-01-01..2026-02-01 (UTC)', config: 'value' },
  start: { flag: '--start <iso>', help: 'period start (inclusive), instead of --period', config: 'cli', hidden: true },
  end: { flag: '--end <iso>', help: 'period end (exclusive), instead of --period', config: 'cli', hidden: true },
  customerMap: { flag: '--customer-map <file>', help: 'CSV mapping your customer IDs to the provider\'s (e.g. account_id,stripe_customer_id)', config: 'customers', hidden: true },
  stripeCustomerMetadata: { flag: '--stripe-customer-metadata <key>', help: 'map customers through this metadata key on each Stripe customer (holds your ID)', config: 'customers', hidden: true },
  plan: { flag: '--plan <name>', help: 'plan to price with (default: the only plan)', config: 'value', hidden: true },
  recording: { flag: '--recording <file>', help: 'what your app sent (kirbege record): matches events one by one when the ledger has ids', config: 'path' },
  recordingSession: { flag: '--recording-session <name>', help: 'the session to read, when the --recording file holds several (kirbege record starts one at each reset)', config: 'value', hidden: true },
  stripeMeterErrors: { flag: '--stripe-meter-errors <file|stripe>', help: 'Stripe meter error reports: "stripe" reads them from the API (GET only), or a file of v1.billing.meter.error_report_triggered events (JSON or JSON Lines) or a CSV of invalid events (identifier, error_code). Rejected events are matched to what you sent', config: 'path', hidden: true },
  providerUsage: { flag: '--provider-usage <file>', help: 'what the provider counted per customer: CSV or JSON Lines (customer, quantity)', config: 'source', hidden: true },
  stripeUsage: { flag: '--stripe-usage', help: 'read what the Stripe meter counted (read-only; STRIPE_SECRET_KEY)', config: 'source', hidden: true },
  meter: { flag: '--meter <id>', help: 'Stripe meter for --stripe-usage (default: the meter of the plan\'s stripe price)', config: 'value', hidden: true },
  invoices: { flag: '--invoices <file>', help: 'invoices as normalized JSON (array or JSON Lines)', config: 'source', hidden: true },
  stripeInvoices: { flag: '--stripe-invoices', help: 'read the customers\' invoices from Stripe (read-only); plans are matched through their stripe links', config: 'source', hidden: true },
  metronomeUsage: { flag: '--metronome-usage', help: 'read what a Metronome billable metric counted (read-only; METRONOME_API_TOKEN; needs --allow-live-read)', config: 'source', hidden: true },
  metronomeMetric: { flag: '--metronome-metric <id>', help: 'billable metric for --metronome-usage (default: the plan\'s metronome.billableMetric)', config: 'value', hidden: true },
  usageFrom: { flag: '--usage-from <provider>', help: 'read what the provider counted (read-only)', config: 'source', choices: ['stripe', 'metronome', ...GENERIC_PROVIDERS] },
  invoicesFrom: { flag: '--invoices-from <provider>', help: 'read the invoices (read-only)', config: 'source', choices: ['stripe', 'metronome', ...GENERIC_PROVIDERS] },
  metronomeInvoices: { flag: '--metronome-invoices', help: 'read the customers\' Metronome invoices (read-only; needs --allow-live-read)', config: 'source', hidden: true },
  customerTerms: { flag: '--customer-terms <file>', help: 'CSV with customer,discount_percent: each customer\'s agreed discount, checked against the invoices\' discount lines', config: 'path', hidden: true },
  credits: { flag: '--credits <file>', help: 'CSV with customer,balance (and optional expires_at): each customer\'s prepaid credit at the start of the period, checked against the credit lines on their invoices', config: 'path', hidden: true },
  customerPeriods: { flag: '--customer-periods <invoices|file>', help: 'for customers who renew on different days. `invoices`: reconcile each customer in the billing period their invoice covers, of the periods that ended inside --period (after its start, up to its end). Or a CSV with customer,start,end (ISO times; a row for customer * covers everyone not listed), which replaces --period. One report a period', config: 'value', hidden: true },
  customerPlans: { flag: '--customer-plans <file>', help: 'CSV with customer,plan: the plan each customer is on (overrides what invoices say)', config: 'path', hidden: true },
  currency: { flag: '--currency <code>', help: 'reconcile only customers on plans in this currency (one currency per run)', config: 'value', hidden: true },
  tolerance: { flag: '--tolerance <units>', help: 'per-customer difference in units treated as equal (default 0)', config: 'amount', hidden: true, fallback: '0' },
  criticalAmount: { flag: '--critical-amount <amount>', help: 'confirmed impact at or above this, in major units, is critical (default 100)', config: 'amount', hidden: true, fallback: '100' },
  previous: { flag: '--previous <report.json>', help: 'carry investigation status forward from an earlier report', config: 'path', hidden: true },
  output: { flag: '-o, --output <report.json>', help: 'write the full report as JSON', config: 'path' },
  corrections: { flag: '--corrections <dir>', help: 'write a corrections pack for the confirmed findings: events to send again, duplicates to cancel, charges to bill by hand. Nothing is sent', config: 'path', hidden: true },
  evidence: { flag: '--evidence <dir>', help: 'write an evidence pack per customer: usage recorded (by day, and every event as CSV), what was sent, counted and invoiced, and whether they agree. One customer\'s data per file, ready to share with that customer', config: 'path', hidden: true },
  evidenceFor: { flag: '--evidence-for <customers...>', help: 'only these customers\' evidence packs (your customer IDs)', config: 'cli', hidden: true },
  markdown: { flag: '--markdown <file>', help: 'also write a Markdown summary (for a CI job summary, an issue or an email)', config: 'path', hidden: true },
  upload: { flag: '--upload', help: 'upload the report to the Kirbege hub (KIRBEGE_HUB_TOKEN); statuses set there are applied first. Only the report is sent: never your keys, and no usage data unless you add --upload-evidence', config: 'switch' },
  uploadEvidence: { flag: '--upload-evidence', help: 'with --upload and --evidence: also store the evidence packs in the hub, for disputes and audits. This sends those customers\' usage events (the packs\' events CSVs) to the hub; without it, no usage data leaves', config: 'switch', hidden: true },
  hubUrl: { flag: '--hub-url <url>', help: 'hub address (default KIRBEGE_HUB_URL)', config: 'value', hidden: true },
  json: { flag: '--json', help: 'print the report as JSON', config: 'cli' },
  customer: { flag: '--customer <ids...>', help: 'print only these customers\' findings (IDs or names); the totals, files, upload and exit code still cover every customer', config: 'cli', hidden: true },
  summary: { flag: '--summary', help: 'print the totals and causes only, not each finding', config: 'cli', hidden: true },
  limit: { flag: '--limit <n>', help: 'findings printed per cause (default 20; 0 prints every one)', config: 'cli', hidden: true },
  failOn: { flag: '--fail-on <confidence>', help: 'exit 1 when an open discrepancy is at least this certain (default potential)', config: 'value', choices: ['confirmed', 'potential', 'investigate', 'never'], fallback: 'potential' },
  customerKey: { flag: '--customer-key <key>', help: 'Stripe payload key holding the customer (default stripe_customer_id)', config: 'value', hidden: true },
  valueKey: { flag: '--value-key <key>', help: 'Stripe payload key holding the value (default value)', config: 'value', hidden: true },
  quantityProperty: { flag: '--quantity-property <name>', help: 'Metronome property holding the quantity', config: 'value', hidden: true },
  allowLiveRead: { flag: '--allow-live-read', help: 'allow a restricted LIVE key (rk_live_) for read-only access; nothing is ever written to a live account', config: 'switch' },
} as const satisfies Record<string, OptionSpec>;

export type AssureOptionKey = keyof typeof ASSURE_OPTIONS;

/** The options after merging. Every key is in ASSURE_OPTIONS and every table key is here (checked below). */
export interface AssureOptions {
  config: string;
  ledger: string;
  start: string;
  end: string;
  period?: string;
  customerMap?: string;
  stripeCustomerMetadata?: string;
  plan?: string;
  recording?: string;
  /** One session of a recording that holds several: each is a separate account's history, never merged. */
  recordingSession?: string;
  stripeMeterErrors?: string;
  providerUsage?: string;
  stripeUsage?: boolean;
  meter?: string;
  invoices?: string;
  stripeInvoices?: boolean;
  metronomeUsage?: boolean;
  metronomeMetric?: string;
  /** Lago, Orb, OpenMeter, Polar or Chargebee: read usage totals or invoices from it (see providers.ts). */
  usageFrom?: GenericProvider;
  invoicesFrom?: GenericProvider;
  metronomeInvoices?: boolean;
  customerPeriods?: string;
  customerPlans?: string;
  customerTerms?: string;
  credits?: string;
  /** One currency per run: customers on plans in other currencies are left out. */
  currency?: string;
  tolerance: string;
  criticalAmount: string;
  previous?: string;
  output?: string;
  markdown?: string;
  corrections?: string;
  evidence?: string;
  evidenceFor?: string[];
  upload?: boolean;
  uploadEvidence?: boolean;
  hubUrl?: string;
  json?: boolean;
  /** What the terminal shows; files and the exit code always cover every customer. */
  customer?: string[];
  summary?: boolean;
  limit?: string;
  failOn: Confidence | 'never';
  customerKey?: string;
  valueKey?: string;
  quantityProperty?: string;
  allowLiveRead?: boolean;
}

type SameKeys<A, B> = [Exclude<A, B>, Exclude<B, A>] extends [never, never] ? true : never;
// Fails to compile when an option is in the table but not in AssureOptions, or the other way round.
true satisfies SameKeys<keyof AssureOptions, AssureOptionKey>;

/** Commander options for `assure`, in table order. `config` gets its default from the caller. */
export function assureCommanderOptions(defaultConfig: string): Option[] {
  return Object.entries(ASSURE_OPTIONS).map(([key, spec]: [string, OptionSpec]) => {
    const o = new Option(spec.flag, spec.help);
    if (spec.choices) o.choices([...spec.choices]);
    if (spec.hidden) o.hideHelp();
    if (key === 'config') o.default(defaultConfig);
    return o;
  });
}

/** The config keys each kind reads (the `source` and `customers` kinds are read through their composite keys). */
export const CONFIG_KEYS_OF_KINDS = { source: ['usage', 'invoices'], customers: ['customers'] } as const;

/** Options whose value can come from `assure:` under their own name. */
export function directConfigKeys(): AssureOptionKey[] {
  return (Object.keys(ASSURE_OPTIONS) as AssureOptionKey[]).filter((k) => ['path', 'value', 'switch', 'amount'].includes(ASSURE_OPTIONS[k].config));
}
