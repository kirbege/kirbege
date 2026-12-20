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
import { parseCustomerCsv } from './customer-csv.js';
import { formatMinorUnits } from './labels.js';
import { createHash } from 'node:crypto';
import { Decimal } from './decimal.js';
import { defaultMinorUnitDigits } from '@kirbege/pricing-engine';
import type { NormalizedInvoice, NormalizedInvoiceLine, Period } from './assurance.js';
import { ConfigError } from './config.js';
import { minorToMajor } from './price-drift.js';
import { csvCell } from './corrections.js';
import { invoiceInDigits } from './invoice-digits.js';
import { addMinor } from './minor.js';
import { invoicesOnce } from './engine/repeats.js';

/** Money for people: fixed decimals and thousands separators, exact (string arithmetic). 248500, 2 -> "2,485.00" */
export function formatMinor(minor: number | string | bigint, digits: number): string {
  return formatMinorUnits(minor, digits, { grouping: true });
}

export type LineKind = NormalizedInvoiceLine['kind'];
const KINDS: LineKind[] = ['usage', 'base_fee', 'minimum', 'discount', 'credit', 'other', 'tax'];
/** The kinds a usage charge can come as when nothing says which lines bill usage. */
const CHARGES: LineKind[] = ['usage', 'base_fee', 'other'];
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
  /** Sum of usage-line quantities, as an exact decimal string. Read it with `usage`: '0' also when there was none to read. */
  usageQuantity: string;
  /**
   * What the invoices say about usage. `no_line`: no line is read as usage (a provider whose lines can only be told
   * apart with a config that names them, or a customer billed for none). `no_quantity`: a usage line gives no quantity.
   */
  usage: 'quantities' | 'no_quantity' | 'no_line';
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
  /** How many decimals the amounts here are in, for each currency seen: a customer's are in their own currency's. */
  currencyDigits: Record<string, number>;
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
  /** How a config names what bills usage at each side's provider ("lago: { billableMetric: <code> }"), for the warning when no line is read as usage. */
  usageLink?: { from?: string; to?: string };
}

/** Minor-unit digits as Stripe counts them (its zero- and three-decimal currencies); two for everything else. */
export const currencyDigits = defaultMinorUnitDigits;

const ms = (iso: string) => Date.parse(iso);
const overlaps = (p: Period, q: Period) => ms(p.start) < ms(q.end) && ms(p.end) > ms(q.start);

function emptySide(): ParitySide {
  return { invoices: [], drafts: 0, currencies: [], amountMinor: 0, taxMinor: 0, byKind: Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<LineKind, number>, usageQuantity: '0', usage: 'no_line' };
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
      if (l.kind !== 'usage') continue;
      if (l.quantity === undefined) s.usage = 'no_quantity';
      else { qty = qty.plus(l.quantity); if (s.usage === 'no_line') s.usage = 'quantities'; }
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

export function compareMigration(oldInput: NormalizedInvoice[], newInput: NormalizedInvoice[], given: MigrationOptions): MigrationParity {
  // An invoice an export holds twice is one invoice: added up twice it would be a mismatch nobody has.
  const [oldOnce, newOnce] = [invoicesOnce(oldInput), invoicesOnce(newInput)];
  const [oldGiven, newGiven] = [oldOnce.invoices, newOnce.invoices];
  // Two providers may write one currency with different decimals (ISK: 100000 at Stripe is 1000 at Lago). Both sides are
  // put in the finest of them, so nothing is lost; an invoice that does not say is in the currency's default.
  const all = [...oldGiven, ...newGiven];
  const usual = (c: string) => given.minorUnitDigits ?? currencyDigits(c);
  const digitsFor = new Map<string, number>();
  for (const i of all) digitsFor.set(i.currency, Math.max(digitsFor.get(i.currency) ?? 0, i.minorUnitDigits ?? usual(i.currency)));
  const inOne = (list: NormalizedInvoice[]) => list.map((i) => invoiceInDigits({ ...i, minorUnitDigits: i.minorUnitDigits ?? usual(i.currency) }, digitsFor.get(i.currency)!));
  const [oldInvoices, newInvoices] = [inOne(oldGiven), inOne(newGiven)];
  const opts: MigrationOptions = { ...given, ...(digitsFor.size === 1 ? { minorUnitDigits: [...digitsFor.values()][0]! } : {}) };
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
  // A side none of whose lines, for any customer, is read as usage: its usage may be in lines of another kind, which is
  // how a provider's invoices come without a config that names what bills usage. Its kinds are then not compared apart.
  const untold = (list: NormalizedInvoice[]) => list.length > 0 && !list.some((i) => i.lines.some((l) => l.kind === 'usage'));
  const oldUntold = untold(oldInvoices), newUntold = untold(newInvoices);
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
      const only = [...currencies][0] ?? 'usd';
      const digits = digitsFor.get(only) ?? usual(only);
      const money = (m: number) => formatMinor(m, digits);
      if (!new Decimal(o.usageQuantity).eq(n.usageQuantity) && o.invoices.length && n.invoices.length) {
        const d = new Decimal(n.usageQuantity).minus(o.usageQuantity);
        const unread = ([[o, opts.from], [n, opts.to]] as const).find(([s]) => s.usage !== 'quantities');
        const g = (v: string) => v.replace(/^(-?\d+)/, (x) => x.replace(/\B(?=(\d{3})+(?!\d))/g, ','));
        // Only two quantities that were read can differ.
        if (unread) notes.push(`usage quantity not compared: ${unread[0].usage === 'no_line' ? `no line on ${unread[1]} is read as usage` : `a usage line on ${unread[1]} gives no quantity`} (${unread[0] === o ? `${opts.to} bills ${g(n.usageQuantity)}` : `${opts.from} bills ${g(o.usageQuantity)}`})`);
        else notes.push(`usage quantity ${g(o.usageQuantity)} → ${g(n.usageQuantity)} (${d.isPositive() ? '+' : ''}${g(d.toFixed())}): the two providers counted different usage`);
      }
      const together = oldUntold !== newUntold && o.invoices.length > 0 && n.invoices.length > 0;
      if (together) {
        const charges = (s: ParitySide) => CHARGES.reduce((t, k) => addMinor(t, s.byKind[k]), 0);
        const d = addMinor(charges(n), -charges(o));
        if (d !== 0) notes.push(`usage, base fee and other lines together ${money(charges(o))} → ${money(charges(n))} (${d > 0 ? '+' : ''}${money(d)})`);
      }
      for (const k of KINDS) {
        if (o.byKind[k] === n.byKind[k] || !o.invoices.length || !n.invoices.length || (together && CHARGES.includes(k))) continue;
        const d = n.byKind[k] - o.byKind[k];
        // What the two sides' own numbers say about why, where they say it: the same quantity at another amount is
        // the price or a tier, and a fee one side does not bill is a fee missing from its plan.
        const sameQuantity = k === 'usage' && o.usage === 'quantities' && n.usage === 'quantities' && new Decimal(o.usageQuantity).eq(n.usageQuantity);
        const why = sameQuantity ? ': the same quantity on both, so the price or a tier differs'
          : k === 'base_fee' && (o.byKind[k] === 0 || n.byKind[k] === 0) ? `: ${o.byKind[k] === 0 ? opts.from : opts.to} bills no base fee`
          : '';
        notes.push(`${KIND_LABEL[k]} ${money(o.byKind[k])} → ${money(n.byKind[k])} (${d > 0 ? '+' : ''}${money(d)})${k === 'tax' && !includeTax ? ', not compared' : ''}${why}`);
      }
      if (o.drafts || n.drafts) notes.push(`draft invoices: ${[o.drafts ? `${o.drafts} on ${opts.from}` : '', n.drafts ? `${n.drafts} on ${opts.to}` : ''].filter(Boolean).join(', ')}; their amounts may still change`);
    }
    return { customer, ...(opts.names?.get(customer) ? { name: opts.names.get(customer)! } : {}), status, old: o, new: n, diffMinor, diffPercent, notes };
  });

  const count = (s: ParityStatus) => customers.filter((c) => c.status === s).length;
  const compared = customers.filter((c) => c.status === 'match' || c.status === 'within_tolerance' || c.status === 'mismatch');
  const allCurrencies = new Set(customers.flatMap((c) => [...c.old.currencies, ...c.new.currencies]));
  const currency = allCurrencies.size === 1 ? [...allCurrencies][0]! : null;
  const warnings: string[] = [...oldOnce.warnings.map((w) => `${given.from}: ${w}`), ...newOnce.warnings.map((w) => `${given.to}: ${w}`)];
  if (allCurrencies.size > 1) warnings.push(`Invoices are in several currencies (${[...allCurrencies].join(', ')}): totals are per customer only, not added up.`);
  const drafts = customers.filter((c) => c.status === 'match' || c.status === 'within_tolerance').filter((c) => c.old.drafts || c.new.drafts);
  if (drafts.length) warnings.push(`${drafts.length} matching customer${drafts.length === 1 ? ' has' : 's have'} a draft invoice whose amounts may still change: ${drafts.slice(0, 10).map((c) => c.customer).join(', ')}${drafts.length > 10 ? ', …' : ''}. Compare again once they are final.`);
  if (oldUntold !== newUntold && oldInvoices.length > 0 && newInvoices.length > 0) {
    const [name, link] = oldUntold ? [opts.from, opts.usageLink?.from] : [opts.to, opts.usageLink?.to];
    warnings.push(`No line on any ${name} invoice is read as usage, so quantities are not compared, and usage, base fees and other lines are compared as one amount. If ${name} does bill usage there, ${link ? `name it in a plan of the config (${link}) and run again` : 'mark those lines as usage'} to see them apart.`);
  }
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
    currencyDigits: Object.fromEntries([...digitsFor].sort(([a], [b]) => (a < b ? -1 : 1))),
    tolerance: { percent: pct.toFixed(), minor: tolMinor }, includeTax, customers, summary,
    inputs: { from: { invoices: oldGiven.length, sha256: fingerprint(oldGiven) }, to: { invoices: newGiven.length, sha256: fingerprint(newGiven) } },
    warnings,
  };
}

/** A CSV of your customer ID, the old provider's ID and the new provider's, with an optional name column. */
export interface MigrationMap { customers: string[]; fromToApp: Map<string, string>; toToApp: Map<string, string>; fromIds: string[]; toIds: string[]; names?: Map<string, string> }

export function parseMigrationMap(text: string, source: string): MigrationMap {
  const { header: named, rows } = parseCustomerCsv(text, source);
  const header = named.map((h) => h.toLowerCase());
  const ci = header.findIndex((h) => ['customer', 'app_customer', 'account_id', 'customer_id'].includes(h));
  const fi = header.indexOf('from'), ti = header.indexOf('to');
  if (ci < 0 || fi < 0 || ti < 0) throw new ConfigError(`${source}: needs a header with customer, from and to (your ID, the old provider's ID, the new provider's ID)`);
  const ni = header.findIndex((h) => ['name', 'customer_name'].includes(h));
  const map: MigrationMap = { customers: [], fromToApp: new Map(), toToApp: new Map(), fromIds: [], toIds: [] };
  const names = new Map<string, string>();
  rows.forEach((cells, i) => {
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

/** The one currency of a side's invoices, or of both sides' where one has none; null where there are several. */
const currencyOf = (c: CustomerParity, s: ParitySide = c.old): string | null => {
  const seen = s.currencies.length ? s.currencies : [...new Set([...c.old.currencies, ...c.new.currencies])];
  return seen.length === 1 ? seen[0]! : null;
};
/** A customer's amount, in their own currency and its decimals. (Amounts in several currencies add up to nothing that can be shown.) */
function customerMoney(p: MigrationParity, c: CustomerParity, minor: number, side?: ParitySide): string {
  const currency = currencyOf(c, side);
  return currency === null ? 'several currencies' : `${formatMinor(minor, p.currencyDigits[currency] ?? currencyDigits(currency))} ${currency.toUpperCase()}`;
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
    const m = (minor: number) => customerMoney(p, c, minor);
    const amounts = c.status === 'only_old' ? `${m(c.old.amountMinor)} on ${p.from}, nothing on ${p.to}`
      : c.status === 'only_new' ? `nothing on ${p.from}, ${m(c.new.amountMinor)} on ${p.to}`
      : c.status === 'currency_differs' ? '' : `${m(c.old.amountMinor)} → ${m(c.new.amountMinor)} (${c.diffMinor > 0 ? '+' : ''}${m(c.diffMinor)}${c.diffPercent !== null ? `, ${c.diffPercent}%` : ''})`;
    out.push(`${mark} ${c.customer}${c.name ? ` (${c.name})` : ''}: ${STATUS_TEXT[c.status]}${amounts ? `, ${amounts}` : ''}`);
    for (const n of c.notes) out.push(`    ${n}`);
    // A customer one side alone bills is often named by nothing but a provider's ID: who it is, is the next question.
    if ((c.status === 'only_old' || c.status === 'only_new') && !c.name) out.push('    no name for it: a name column in the customer map (name) shows who it is here');
  }
  for (const w of p.warnings) out.push(`! ${w}`);
  return `${out.join('\n')}\n`;
}

/** The finance-readable report: verdict, totals, every difference explained, the method, inputs and a sign-off. */
export function formatMigrationMarkdown(p: MigrationParity, meta: { generatedAt: string; version: string }): string {
  const s = p.summary;
  const esc = (t: string) => t.replace(/\|/g, '\\|');
  const row = (c: CustomerParity) => `| ${esc(c.customer)}${c.name ? ` (${esc(c.name)})` : ''} | ${STATUS_TEXT[c.status]} | ${c.old.invoices.length ? customerMoney(p, c, c.old.amountMinor, c.old) : '—'} | ${c.new.invoices.length ? customerMoney(p, c, c.new.amountMinor, c.new) : '—'} | ${c.old.invoices.length && c.new.invoices.length && c.status !== 'currency_differs' ? `${c.diffMinor > 0 ? '+' : ''}${customerMoney(p, c, c.diffMinor)}` : '—'} | ${esc(c.notes.join('; ')) || ' '} |`;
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
  // Each in its own currency's decimals; empty where the amounts are in several, or the two sides' differ.
  const major = (c: CustomerParity, m: number, side?: ParitySide) => { const currency = currencyOf(c, side); return currency === null ? '' : minorToMajor(String(m), p.currencyDigits[currency] ?? currencyDigits(currency)); };
  const head = 'customer,name,status,currency,old_amount,new_amount,difference,difference_percent,old_usage_quantity,new_usage_quantity,old_invoices,new_invoices,notes';
  const rows = p.customers.map((c) => [
    c.customer, c.name ?? '', c.status, [...new Set([...c.old.currencies, ...c.new.currencies])].join('/'), major(c, c.old.amountMinor, c.old), major(c, c.new.amountMinor, c.new), c.status === 'currency_differs' ? '' : major(c, c.diffMinor),
    // Empty, not 0, when no quantity was read.
    c.status === 'currency_differs' ? '' : c.diffPercent ?? '', c.old.usage === 'quantities' ? c.old.usageQuantity : '', c.new.usage === 'quantities' ? c.new.usageQuantity : '', c.old.invoices.join(' '), c.new.invoices.join(' '), c.notes.join('; '),
  ].map((v) => q(String(v))).join(','));
  return `${[head, ...rows].join('\n')}\n`;
}
