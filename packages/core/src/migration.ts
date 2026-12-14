/**
 * Migration parity: when a company moves billing from one provider to another (Stripe Billing meters to Metronome,
 * Stripe to Orb, Chargebee to Lago...), both run side by side for a period and every customer's invoice from the new
 * provider must match the old one before cutting over. Stripe's own Metronome migration guide and Orb's Stripe
 * migration guide both prescribe this parallel run with an invoice parity check.
 *
 * This compares the two sides' invoices per customer for one period, in exact integer minor units, and says for each
 * customer whether they match, where they differ (usage quantity, base fee, discounts, credits, minimums, tax), and
 * whether the whole migration passes the gate. It reads only: it never changes either provider.
 *
 * Rules:
 *   - A line counts when its own service period (or, without one, its invoice's) overlaps the period compared.
 *   - Void invoices are never read (the provider readers skip them). Drafts are compared and flagged.
 *   - Tax is reported but left out of the comparison by default: providers compute it differently or not at all
 *     during a parallel run. `includeTax` puts it back.
 *   - A difference is within tolerance when |new - old| <= max(toleranceMinor, |old| x tolerancePercent / 100).
 *     Both default to 0: exact. Rounding of a cent is a difference unless a tolerance says otherwise.
 *   - The gate passes only when no customer mismatches, differs in currency, or has invoices on one side only.
 */
import { formatMinorUnits } from './labels.js';
import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import { defaultMinorUnitDigits } from '@kirbege/pricing-engine';
import type { NormalizedInvoice, NormalizedInvoiceLine, Period } from './assurance.js';
import { ConfigError } from './config.js';
import { minorToMajor } from './price-drift.js';
import { csvCell } from './corrections.js';
import { addMinor } from './minor.js';

/** Money for people: fixed decimals and thousands separators, exact (string arithmetic). 248500, 2 -> "2,485.00" */
export function formatMinor(minor: number | string | bigint, digits: number): string {
  return formatMinorUnits(minor, digits, { grouping: true });
}

export type LineKind = NormalizedInvoiceLine['kind'];
const KINDS: LineKind[] = ['usage', 'base_fee', 'minimum', 'discount', 'credit', 'other', 'tax'];
const KIND_LABEL: Record<LineKind, string> = {
  usage: 'usage charges', base_fee: 'base fee', minimum: 'minimum true-up', discount: 'discounts', credit: 'credits', other: 'other lines', tax: 'tax',
};

export type ParityStatus = 'match' | 'within_tolerance' | 'mismatch' | 'only_old' | 'only_new' | 'currency_differs' | 'no_invoices';

export interface ParitySide {
  invoices: string[];
  drafts: number;
  /** Lowercase ISO codes seen on this side's invoices for the period. */
  currencies: string[];
  /** The compared amount (all lines in the period, tax included only when includeTax). */
  amountMinor: number;
  taxMinor: number;
  byKind: Record<LineKind, number>;
  /** Sum of usage-line quantities, as an exact decimal string. */
  usageQuantity: string;
}

export interface CustomerParity {
  customer: string;
  name?: string;
  status: ParityStatus;
  old: ParitySide;
  new: ParitySide;
  /** new - old, in minor units. */
  diffMinor: number;
  /** (new - old) / old x 100, to 2 decimals; null when old is 0. */
  diffPercent: string | null;
  /** Where the difference is: one line per kind that differs, plus drafts and currency notes. */
  notes: string[];
}

export interface MigrationParity {
  period: Period;
  from: string;
  to: string;
  currency: string | null;
  minorUnitDigits: number;
  tolerance: { percent: string; minor: number };
  includeTax: boolean;
  customers: CustomerParity[];
  summary: {
    customers: number;
    match: number;
    withinTolerance: number;
    mismatch: number;
    onlyOld: number;
    onlyNew: number;
    currencyDiffers: number;
    noInvoices: number;
    oldTotalMinor: number;
    newTotalMinor: number;
    /** Sum of new - old over compared customers. */
    netDiffMinor: number;
    /** Sum of |new - old|: differences in both directions do not cancel out. */
    absDiffMinor: number;
    pass: boolean;
  };
  /** Fingerprints of the inputs, so a reviewer can tell the report was produced from these exact invoices. */
  inputs: { from: { invoices: number; sha256: string }; to: { invoices: number; sha256: string } };
  warnings: string[];
}

export interface MigrationOptions {
  period: Period;
  from: string;
  to: string;
  /** Customers to compare, in your IDs; default: every customer seen on either side. */
  customers?: string[];
  names?: Map<string, string>;
  tolerancePercent?: string;
  toleranceMinor?: number;
  includeTax?: boolean;
  /** Minor-unit digits for display; default from the currency (2 for most, 0 for JPY and others, 3 for KWD...). */
  minorUnitDigits?: number;
}

/** Minor-unit digits as Stripe counts them (its zero- and three-decimal currencies); two for everything else. */
export const currencyDigits = defaultMinorUnitDigits;

const ms = (iso: string) => Date.parse(iso);
const overlaps = (p: Period, q: Period) => ms(p.start) < ms(q.end) && ms(p.end) > ms(q.start);

function emptySide(): ParitySide {
  return { invoices: [], drafts: 0, currencies: [], amountMinor: 0, taxMinor: 0, byKind: Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<LineKind, number>, usageQuantity: '0' };
}

function sideOf(invoices: NormalizedInvoice[], period: Period, includeTax: boolean): ParitySide {
  const s = emptySide();
  let qty = new Decimal(0);
  for (const inv of invoices) {
    const lines = inv.lines.filter((l) => overlaps(l.period ?? inv.period, period));
    if (lines.length === 0) continue;
    s.invoices.push(inv.id);
    if (inv.status && /^draft$/i.test(inv.status)) s.drafts++;
    if (!s.currencies.includes(inv.currency)) s.currencies.push(inv.currency);
    for (const l of lines) {
      if (!Number.isSafeInteger(l.amountMinor)) throw new ConfigError(`Invoice ${inv.id} line ${l.id}: amountMinor must be a whole number of minor units, at most ${Number.MAX_SAFE_INTEGER}`);
      s.byKind[l.kind] = addMinor(s.byKind[l.kind], l.amountMinor);
      if (l.kind === 'tax') s.taxMinor = addMinor(s.taxMinor, l.amountMinor);
      if (l.kind !== 'tax' || includeTax) s.amountMinor = addMinor(s.amountMinor, l.amountMinor);
      if (l.kind === 'usage' && l.quantity !== undefined) qty = qty.plus(l.quantity);
    }
  }
  s.usageQuantity = qty.toFixed();
  return s;
}

/** Content fingerprint: invoices sorted by ID, so the same invoices in any order give the same hash. */
function fingerprint(invoices: NormalizedInvoice[]): string {
  const sorted = [...invoices].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((i) => ({ ...i, source: undefined }));
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

export function compareMigration(oldInvoices: NormalizedInvoice[], newInvoices: NormalizedInvoice[], opts: MigrationOptions): MigrationParity {
  if (!(ms(opts.period.start) < ms(opts.period.end))) throw new ConfigError('The period must start before it ends');
  const pct = new Decimal(opts.tolerancePercent ?? '0');
  const tolMinor = opts.toleranceMinor ?? 0;
  if (pct.isNegative() || !Number.isSafeInteger(tolMinor) || tolMinor < 0) throw new ConfigError('Tolerances must be zero or positive (a whole number of minor units)');
  const includeTax = Boolean(opts.includeTax);
  const by = (list: NormalizedInvoice[]) => {
    const m = new Map<string, NormalizedInvoice[]>();
    for (const inv of list) m.set(inv.customer, [...(m.get(inv.customer) ?? []), inv]);
    return m;
  };
  const oldBy = by(oldInvoices), newBy = by(newInvoices);
  const ids = opts.customers ?? [...new Set([...oldBy.keys(), ...newBy.keys()])];
  const customers = [...ids].sort().map((customer): CustomerParity => {
    const o = sideOf(oldBy.get(customer) ?? [], opts.period, includeTax);
    const n = sideOf(newBy.get(customer) ?? [], opts.period, includeTax);
    const diffMinor = addMinor(n.amountMinor, -o.amountMinor);
    const diffPercent = o.amountMinor === 0 ? null : new Decimal(diffMinor).div(Math.abs(o.amountMinor)).times(100).toFixed(2);
    const notes: string[] = [];
    let status: ParityStatus;
    const currencies = new Set([...o.currencies, ...n.currencies]);
    if (o.invoices.length === 0 && n.invoices.length === 0) status = 'no_invoices';
    else if (n.invoices.length === 0) status = 'only_old';
    else if (o.invoices.length === 0) status = 'only_new';
    else if (currencies.size > 1) { status = 'currency_differs'; notes.push(`currencies differ: ${opts.from} ${o.currencies.join('/')}, ${opts.to} ${n.currencies.join('/')}`); }
    else if (diffMinor === 0) status = 'match';
    else {
      const allowed = Decimal.max(tolMinor, new Decimal(Math.abs(o.amountMinor)).times(pct).div(100));
      status = new Decimal(Math.abs(diffMinor)).lte(allowed) ? 'within_tolerance' : 'mismatch';
    }
    if (status !== 'no_invoices' && status !== 'currency_differs') {
      const digits = opts.minorUnitDigits ?? currencyDigits([...currencies][0] ?? 'usd');
      const money = (m: number) => formatMinor(m, digits);
      if (!new Decimal(o.usageQuantity).eq(n.usageQuantity) && o.invoices.length && n.invoices.length) {
        const d = new Decimal(n.usageQuantity).minus(o.usageQuantity);
        const g = (v: string) => v.replace(/^(-?\d+)/, (x) => x.replace(/\B(?=(\d{3})+(?!\d))/g, ','));
        notes.push(`usage quantity ${g(o.usageQuantity)} → ${g(n.usageQuantity)} (${d.isPositive() ? '+' : ''}${g(d.toFixed())}): the two providers counted different usage`);
      }
      for (const k of KINDS) {
        if (o.byKind[k] === n.byKind[k] || !o.invoices.length || !n.invoices.length) continue;
        const d = n.byKind[k] - o.byKind[k];
        notes.push(`${KIND_LABEL[k]} ${money(o.byKind[k])} → ${money(n.byKind[k])} (${d > 0 ? '+' : ''}${money(d)})${k === 'tax' && !includeTax ? ', not compared' : ''}`);
      }
      if (o.drafts || n.drafts) notes.push(`draft invoices: ${[o.drafts ? `${o.drafts} on ${opts.from}` : '', n.drafts ? `${n.drafts} on ${opts.to}` : ''].filter(Boolean).join(', ')}; their amounts may still change`);
    }
    return { customer, ...(opts.names?.get(customer) ? { name: opts.names.get(customer)! } : {}), status, old: o, new: n, diffMinor, diffPercent, notes };
  });

  const count = (s: ParityStatus) => customers.filter((c) => c.status === s).length;
  const compared = customers.filter((c) => c.status === 'match' || c.status === 'within_tolerance' || c.status === 'mismatch');
  const allCurrencies = new Set(customers.flatMap((c) => [...c.old.currencies, ...c.new.currencies]));
  const currency = allCurrencies.size === 1 ? [...allCurrencies][0]! : null;
  const warnings: string[] = [];
  if (allCurrencies.size > 1) warnings.push(`Invoices are in several currencies (${[...allCurrencies].join(', ')}): totals are per customer only, not added up.`);
  const drafts = customers.filter((c) => c.status === 'match' || c.status === 'within_tolerance').filter((c) => c.old.drafts || c.new.drafts);
  if (drafts.length) warnings.push(`${drafts.length} matching customer${drafts.length === 1 ? ' has' : 's have'} a draft invoice whose amounts may still change: ${drafts.slice(0, 10).map((c) => c.customer).join(', ')}${drafts.length > 10 ? ', …' : ''}. Compare again once they are final.`);
  if (oldInvoices.length === 0) warnings.push(`No invoices were read from ${opts.from} for this period.`);
  if (newInvoices.length === 0) warnings.push(`No invoices were read from ${opts.to} for this period.`);
  const sum = (f: (c: CustomerParity) => number) => (currency ? compared.reduce((a, c) => a + f(c), 0) : 0);
  const summary = {
    customers: customers.length, match: count('match'), withinTolerance: count('within_tolerance'), mismatch: count('mismatch'),
    onlyOld: count('only_old'), onlyNew: count('only_new'), currencyDiffers: count('currency_differs'), noInvoices: count('no_invoices'),
    oldTotalMinor: sum((c) => c.old.amountMinor), newTotalMinor: sum((c) => c.new.amountMinor),
    netDiffMinor: sum((c) => c.diffMinor), absDiffMinor: sum((c) => Math.abs(c.diffMinor)),
    pass: false,
  };
  summary.pass = summary.mismatch + summary.onlyOld + summary.onlyNew + summary.currencyDiffers === 0 && compared.length > 0;
  if (compared.length === 0) warnings.push('No customer had invoices on both sides, so nothing was compared: the gate does not pass.');
  return {
    period: opts.period, from: opts.from, to: opts.to, currency,
    minorUnitDigits: opts.minorUnitDigits ?? currencyDigits(currency ?? 'usd'),
    tolerance: { percent: pct.toFixed(), minor: tolMinor }, includeTax, customers, summary,
    inputs: { from: { invoices: oldInvoices.length, sha256: fingerprint(oldInvoices) }, to: { invoices: newInvoices.length, sha256: fingerprint(newInvoices) } },
    warnings,
  };
}

/** A CSV of your customer ID, the old provider's ID and the new provider's, with an optional name column. */
export interface MigrationMap { customers: string[]; fromToApp: Map<string, string>; toToApp: Map<string, string>; fromIds: string[]; toIds: string[]; names?: Map<string, string> }

export function parseMigrationMap(text: string, source: string): MigrationMap {
  const rows = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const header = (rows.shift() ?? '').split(',').map((h) => h.trim().replace(/^"|"$/g, '').toLowerCase());
  const ci = header.findIndex((h) => ['customer', 'app_customer', 'account_id', 'customer_id'].includes(h));
  const fi = header.indexOf('from'), ti = header.indexOf('to');
  if (ci < 0 || fi < 0 || ti < 0) throw new ConfigError(`${source}: needs a header with customer, from and to (your ID, the old provider's ID, the new provider's ID)`);
  const ni = header.findIndex((h) => ['name', 'customer_name'].includes(h));
  const map: MigrationMap = { customers: [], fromToApp: new Map(), toToApp: new Map(), fromIds: [], toIds: [] };
  const names = new Map<string, string>();
  rows.forEach((r, i) => {
    const cells = r.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
    const [c, f, t] = [cells[ci], cells[fi], cells[ti]];
    if (!c) throw new ConfigError(`${source}: row ${i + 1} has no customer`);
    if (map.customers.includes(c)) throw new ConfigError(`${source}: ${c} appears twice`);
    map.customers.push(c);
    for (const [id, m, list, side] of [[f, map.fromToApp, map.fromIds, 'from'], [t, map.toToApp, map.toIds, 'to']] as const) {
      if (!id) continue; // not on that side yet (a new customer, or one left behind): reported as only_old / only_new
      if (m.has(id)) throw new ConfigError(`${source}: ${side} ID ${id} is mapped from both ${m.get(id)} and ${c}`);
      m.set(id, c);
      list.push(id);
    }
    if (ni >= 0 && cells[ni]) names.set(c, cells[ni]!);
  });
  if (names.size) map.names = names;
  return map;
}

/** Puts invoices into your customer IDs (an unmapped provider ID stays as it is, and is reported as its own row). */
export function toAppCustomers(invoices: NormalizedInvoice[], toApp: Map<string, string> | undefined): NormalizedInvoice[] {
  return toApp ? invoices.map((i) => ({ ...i, customer: toApp.get(i.customer) ?? i.customer })) : invoices;
}

const STATUS_TEXT: Record<ParityStatus, string> = {
  match: 'match', within_tolerance: 'within tolerance', mismatch: 'MISMATCH', only_old: 'only on old provider', only_new: 'only on new provider',
  currency_differs: 'currency differs', no_invoices: 'no invoices',
};

function money(p: MigrationParity, minor: number): string {
  return `${formatMinor(minor, p.minorUnitDigits)}${p.currency ? ` ${p.currency.toUpperCase()}` : ''}`;
}

function periodText(p: Period): string {
  return `${p.start.slice(0, 10)} to ${p.end.slice(0, 10)}`;
}

function toleranceText(p: MigrationParity): string {
  if (p.tolerance.percent === '0' && p.tolerance.minor === 0) return 'exact (no tolerance)';
  return [p.tolerance.percent !== '0' ? `${p.tolerance.percent}% of the old amount` : '', p.tolerance.minor ? `${p.tolerance.minor} minor units` : ''].filter(Boolean).join(' or ') + ', whichever is larger';
}

export function formatMigrationText(p: MigrationParity): string {
  const s = p.summary;
  const out: string[] = [];
  out.push(`Migration parity, ${p.from} → ${p.to}, ${periodText(p.period)}`);
  out.push(`${s.pass ? '✓ PASS' : '✗ FAIL'}: ${s.match} match, ${s.withinTolerance} within tolerance, ${s.mismatch} mismatch, ${s.onlyOld} only on ${p.from}, ${s.onlyNew} only on ${p.to}${s.currencyDiffers ? `, ${s.currencyDiffers} in different currencies` : ''} (${s.customers} customer${s.customers === 1 ? '' : 's'}; tolerance ${toleranceText(p)}; tax ${p.includeTax ? 'included' : 'not compared'})`);
  if (p.currency) out.push(`Totals: ${p.from} ${money(p, s.oldTotalMinor)}, ${p.to} ${money(p, s.newTotalMinor)}; net ${s.netDiffMinor > 0 ? '+' : ''}${money(p, s.netDiffMinor)}, gross difference ${money(p, s.absDiffMinor)}`);
  const shown = p.customers.filter((c) => c.status !== 'match' && c.status !== 'no_invoices');
  if (shown.length) out.push('');
  for (const c of shown) {
    const mark = c.status === 'within_tolerance' ? '~' : '✗';
    const amounts = c.status === 'only_old' ? `${money(p, c.old.amountMinor)} on ${p.from}, nothing on ${p.to}`
      : c.status === 'only_new' ? `nothing on ${p.from}, ${money(p, c.new.amountMinor)} on ${p.to}`
      : c.status === 'currency_differs' ? '' : `${money(p, c.old.amountMinor)} → ${money(p, c.new.amountMinor)} (${c.diffMinor > 0 ? '+' : ''}${money(p, c.diffMinor)}${c.diffPercent !== null ? `, ${c.diffPercent}%` : ''})`;
    out.push(`${mark} ${c.customer}${c.name ? ` (${c.name})` : ''}: ${STATUS_TEXT[c.status]}${amounts ? `, ${amounts}` : ''}`);
    for (const n of c.notes) out.push(`    ${n}`);
  }
  for (const w of p.warnings) out.push(`! ${w}`);
  return `${out.join('\n')}\n`;
}

/** The finance-readable report: verdict, totals, every difference explained, the method, inputs and a sign-off. */
export function formatMigrationMarkdown(p: MigrationParity, meta: { generatedAt: string; version: string }): string {
  const s = p.summary;
  const esc = (t: string) => t.replace(/\|/g, '\\|');
  const row = (c: CustomerParity) => `| ${esc(c.customer)}${c.name ? ` (${esc(c.name)})` : ''} | ${STATUS_TEXT[c.status]} | ${c.old.invoices.length ? money(p, c.old.amountMinor) : '—'} | ${c.new.invoices.length ? money(p, c.new.amountMinor) : '—'} | ${c.old.invoices.length && c.new.invoices.length ? `${c.diffMinor > 0 ? '+' : ''}${money(p, c.diffMinor)}` : '—'} | ${esc(c.notes.join('; ')) || ' '} |`;
  const differences = p.customers.filter((c) => !['match', 'no_invoices'].includes(c.status));
  const lines = [
    `# Billing migration parity: ${p.from} to ${p.to}`,
    '',
    `Period: ${periodText(p.period)} (end exclusive). Generated ${meta.generatedAt} by Kirbege ${meta.version}.`,
    '',
    `**Result: ${s.pass ? 'PASS' : 'FAIL'}.** ${s.pass ? `Every customer with invoices on both providers matches${s.withinTolerance ? ' or is within the agreed tolerance' : ''}, and none is billed by only one of them.` : 'At least one customer differs beyond the tolerance, is billed by only one provider, or is billed in a different currency. Resolve each row below before cutting over.'}`,
    '',
    '| | Customers |',
    '|---|---|',
    `| Match exactly | ${s.match} |`,
    `| Within tolerance | ${s.withinTolerance} |`,
    `| Mismatch | ${s.mismatch} |`,
    `| Only on ${p.from} | ${s.onlyOld} |`,
    `| Only on ${p.to} | ${s.onlyNew} |`,
    ...(s.currencyDiffers ? [`| Different currency | ${s.currencyDiffers} |`] : []),
    ...(s.noInvoices ? [`| No invoices on either | ${s.noInvoices} |`] : []),
    `| **Total** | **${s.customers}** |`,
    '',
    ...(p.currency ? [
      `Billed on ${p.from}: **${money(p, s.oldTotalMinor)}**. Billed on ${p.to}: **${money(p, s.newTotalMinor)}**. Net difference ${s.netDiffMinor > 0 ? '+' : ''}${money(p, s.netDiffMinor)}; gross difference (both directions, not netted) ${money(p, s.absDiffMinor)}. Customers billed by only one provider are not in these totals.`,
      '',
    ] : []),
    '## Differences',
    '',
    ...(differences.length ? [
      `| Customer | Status | ${p.from} | ${p.to} | Difference | Where |`,
      '|---|---|---|---|---|---|',
      ...differences.map(row),
    ] : ['None.']),
    '',
    ...(p.warnings.length ? ['## Warnings', '', ...p.warnings.map((w) => `- ${w}`), ''] : []),
    '## Method',
    '',
    `- Invoices from both providers were read for the period (void invoices excluded). A line counts when its own service period, or its invoice's, overlaps the period.`,
    `- Customers are compared in your own customer IDs${p.customers.some((c) => c.name) ? ', with names from the mapping' : ''}.`,
    `- Amounts are exact, in minor units; no floating point. Tax is ${p.includeTax ? 'included in the comparison' : 'shown in the notes but not compared, because providers compute it differently during a parallel run'}.`,
    `- Tolerance: ${toleranceText(p)}.`,
    `- The gate passes only when no customer mismatches, differs in currency, or is billed by only one provider.`,
    `- Kirbege only read both providers. It changed nothing in either.`,
    '',
    '## Inputs',
    '',
    `| Side | Invoices | SHA-256 of the normalized invoices |`,
    '|---|---|---|',
    `| ${p.from} | ${p.inputs.from.invoices} | \`${p.inputs.from.sha256}\` |`,
    `| ${p.to} | ${p.inputs.to.invoices} | \`${p.inputs.to.sha256}\` |`,
    '',
    'Save the invoices with `--save-invoices` to keep the exact inputs behind these fingerprints.',
    '',
    '## Sign-off',
    '',
    '| | Name | Date |',
    '|---|---|---|',
    '| Prepared by | | |',
    '| Reviewed by | | |',
    '',
  ];
  return lines.join('\n');
}

export function formatMigrationCsv(p: MigrationParity): string {
  const q = csvCell; // a report for people: formulas neutralized
  const major = (m: number) => minorToMajor(String(m), p.minorUnitDigits);
  const head = 'customer,name,status,currency,old_amount,new_amount,difference,difference_percent,old_usage_quantity,new_usage_quantity,old_invoices,new_invoices,notes';
  const rows = p.customers.map((c) => [
    c.customer, c.name ?? '', c.status, [...new Set([...c.old.currencies, ...c.new.currencies])].join('/'), major(c.old.amountMinor), major(c.new.amountMinor), major(c.diffMinor),
    c.diffPercent ?? '', c.old.usageQuantity, c.new.usageQuantity, c.old.invoices.join(' '), c.new.invoices.join(' '), c.notes.join('; '),
  ].map((v) => q(String(v))).join(','));
  return `${[head, ...rows].join('\n')}\n`;
}
