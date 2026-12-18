/**
 * Metronome contracts, read (never written) for `kirbege assure --invoices-from metronome`: the overrides that change
 * a customer's price, and the prepaid commits and credits their invoices should draw down.
 *
 * Read with POST /v2/contracts/list { customer_id, include_ledgers: true }, a list call ("For a given customer,
 * lists a page of their contracts"; in READ_ONLY_POSTS). Shapes and rules follow Metronome's API reference and
 * guides (read 2026-12-09). Checked end to end in a sandbox on 2026-12-09 (scripts/verify/metronome-contracts.mjs):
 * multiplier, overwrite, tag-targeted and tiered overrides; a credit drawn on a draft invoice; a prepaid commit across
 * two periods, on a finalized invoice and the next period's draft; postpaid commitments with and without a true-up.
 * The documented rules relied on:
 *   - "For a given line item on a usage invoice, only one override is prioritized. Overrides don't stack."
 *   - "Overwrite overrides have the highest priority and always take precedence over multiplier or tiered
 *     overrides." "In the case of multiple applicable overwrite overrides, the last-added overwrite override applies."
 *   - Multipliers: LOWEST_MULTIPLIER (the default) applies "the largest discount"; EXPLICIT, "the override with the
 *     lowest priority value". The v2 API does not return the contract's setting (seen in a sandbox), so several
 *     multiplier overrides are only resolved when it is returned, or by distinct explicit priorities.
 *   - Ledger amounts have no documented sign, so entries are read by their type, never by their sign.
 *
 * Anything else is not modelled, and says so instead of guessing: an override targeted by specifiers other than
 * products and tags (pricing or presentation groups, commits), one that starts or ends inside the period, a tiered
 * override on a list price that is not per unit, commit-rate overrides; for prepaid commits, quantity-based or
 * non-currency commits, commits limited by tags or specifiers, and ledger entries other than segment starts and
 * invoice deductions; for postpaid commitments, ones counting spend on other products than the plan's. A price that cannot be modelled makes the customer's price unknown, so
 * a contract term is never reported as a confirmed loss.
 */
import { Decimal } from '@kirbege/core';
import { minorToMajor } from '@kirbege/core';
import type { PricingModel, UsagePrice } from '@kirbege/pricing-engine';
import type { MetronomeClient } from './client.js';
import { fiatOf, metronomeUsagePrice, type MetronomeRate } from './pricing.js';

export interface MetronomeOverride {
  id: string;
  created_at?: string;
  starting_at: string;
  ending_before?: string | null;
  product?: { id: string; name?: string } | null;
  applicable_product_tags?: string[] | null;
  override_specifiers?: { product_id?: string | null; product_tags?: string[] | null; [k: string]: unknown }[] | null;
  entitled?: boolean | null;
  type?: string | null;
  priority?: number | null;
  multiplier?: number | null;
  overwrite_rate?: MetronomeRate | null;
  override_tiers?: { size?: number | null; multiplier: number }[] | null;
  is_commit_specific?: boolean | null;
  target?: string | null;
}

export interface MetronomeLedgerEntry { type: string; timestamp: string; amount?: number; segment_id?: string; invoice_id?: string }

export interface MetronomeCommit {
  id: string;
  type?: string;
  name?: string;
  archived_at?: string | null;
  access_schedule?: {
    access_type?: string | null;
    credit_type?: { id: string; name: string };
    schedule_items: { id: string; amount: number; starting_at: string; ending_before: string }[];
  };
  applicable_product_ids?: string[] | null;
  applicable_product_tags?: string[] | null;
  specifiers?: unknown[] | null;
  ledger?: MetronomeLedgerEntry[];
}

export interface MetronomeContract {
  id: string;
  starting_at: string;
  ending_before?: string | null;
  archived_at?: string | null;
  multiplier_override_prioritization?: string | null;
  overrides?: MetronomeOverride[];
  commits?: MetronomeCommit[];
  credits?: MetronomeCommit[];
}

/**
 * Each customer's contracts (all pages), keyed by your customer ID. One that cannot be read is in `unread` with the
 * reason, and the others are kept: what their contract says about their price is not known, which is not the same as
 * a contract that says nothing.
 */
export async function fetchMetronomeContracts(client: MetronomeClient, customers: Record<string, string>): Promise<{ contracts: Record<string, MetronomeContract[]>; unread: Record<string, string> }> {
  const contracts: Record<string, MetronomeContract[]> = {};
  const unread: Record<string, string> = {};
  for (const [ledgerId, uuid] of Object.entries(customers)) {
    try {
      const out: MetronomeContract[] = [];
      let cursor: string | null = null;
      do {
        const page: { data: MetronomeContract[]; next_page?: string | null } = await client.postQuery('/v2/contracts/list', { customer_id: uuid, include_ledgers: true, ...(cursor ? { cursor } : {}) });
        out.push(...page.data);
        cursor = page.next_page ?? null;
      } while (cursor);
      contracts[ledgerId] = out;
    } catch (err) {
      unread[ledgerId] = (err as Error).message;
    }
  }
  return { contracts, unread };
}

export interface ContractTerms {
  /** The customer's usage price under their contract, when an override changes it and it could be modelled. */
  usage?: UsagePrice;
  /** The rate replaces the plan's, so the plan's free allowance and cap (includedUnits, maxBillableUnits) go with it. */
  replacesAllowance?: true;
  /** How it was derived, for the plan's name in the report. */
  label?: string;
  /** Why the customer's price is not known, when an override applies that could not be modelled. */
  priceUnknown?: string;
  /** Prepaid commits and credits available at the start of the period, in major units, and the earliest expiry. */
  credit?: { balance: string; expiresAt?: string };
  /** Why commits and credits were not checked for this customer. */
  creditNotChecked?: string;
  /** Postpaid commitments whose term ends in the period, for the engine's true-up check. */
  commitments?: PostpaidCommitment[];
  /** Why a postpaid commitment ending in the period was not checked. */
  commitmentNotChecked?: string;
}

/**
 * A postpaid commitment (minimum spend) whose term ends in the period. Measured in a sandbox 2026-12-09: usage is
 * billed as usual (the commit's "applied" line is not in the invoice total), and at the term's end Metronome issues a
 * SCHEDULED invoice with a `postpaid_trueup` line for the shortfall, recorded in the ledger as POSTPAID_COMMIT_TRUEUP.
 */
export interface PostpaidCommitment {
  id: string;
  name: string;
  /** The commitment, in minor units. */
  amountMinor: number;
  /** When the term ends. */
  termEnd: string;
  /** Drawn by earlier periods' invoices (the ledger's deductions for invoices other than this period's). */
  usedBeforeMinor: number;
  /** The true-up Metronome recorded, or null when it recorded none. */
  trueUpMinor: number | null;
  /** The true-up's invoice, when there is one. */
  trueUpInvoice?: string;
  /** The product whose spend it counts (invoice usage lines' `priceRef`): only that product's usage is used against it. */
  priceRef?: string;
}

const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : Number.POSITIVE_INFINITY);
const overlaps = (s: string, e: string | null | undefined, start: number, end: number) => ms(s) < end && ms(e) > start;

/** A multiplier override applied to the plan's list price: every unit price (and tier fee) times the multiplier. */
function scaleUsage(usage: UsagePrice, m: number): UsagePrice {
  const k = new Decimal(String(m));
  const times = (p: string | number | Decimal) => new Decimal(p).times(k).toString();
  if (usage.type === 'per_unit') return { ...usage, unitPrice: times(usage.unitPrice) };
  if (usage.type === 'package') return { ...usage, packagePrice: times(usage.packagePrice) };
  return { ...usage, tiers: usage.tiers.map((t) => ({ ...t, ...(t.unitPrice !== undefined ? { unitPrice: times(t.unitPrice) } : {}), ...(t.flatFee !== undefined ? { flatFee: times(t.flatFee) } : {}) })) };
}

/**
 * A tiered override on a per-unit list price: tiers of units, each at the list price times its multiplier, graduated.
 * Measured in a sandbox (2026-12-09): tiers [400 × 1, then × 0.5] on 1,000 units at 10¢ billed two lines, 400 × 10¢
 * and 600 × 5¢. On a list price that is itself tiered, how the two combine is not known.
 */
function tieredUsage(usage: UsagePrice, tiers: { size?: number | null; multiplier: number }[]): UsagePrice | string {
  if (usage.type !== 'per_unit') return `a tiered override on a ${usage.type} list price`;
  if (!tiers.length || tiers.some((t) => typeof t.multiplier !== 'number' || t.multiplier < 0)) return 'a tiered override without valid tiers';
  let upTo = new Decimal(0);
  const out: { upTo: string; unitPrice: string }[] = [];
  for (const [i, t] of tiers.entries()) {
    const last = i === tiers.length - 1;
    if (!last && typeof t.size !== 'number') return 'a tiered override whose tier other than the last has no size';
    const price = new Decimal(usage.unitPrice).times(String(t.multiplier)).toString();
    if (last && typeof t.size !== 'number') { out.push({ upTo: 'inf', unitPrice: price }); break; }
    upTo = upTo.plus(String(t.size));
    out.push({ upTo: upTo.toString(), unitPrice: price });
  }
  if (out.at(-1)!.upTo !== 'inf') out.push({ upTo: 'inf', unitPrice: usage.unitPrice.toString() }); // past the last tier: the list price
  return { type: 'graduated', tiers: out };
}

/**
 * What a customer's contracts say about their price and prepaid balance for one period. `product` is the plan's
 * Metronome product and `productTags` its tags (undefined: not read); `model` its pricing; `otherCharges` whether their invoices carry charges besides this usage
 * (fixed fees), which an unrestricted commit could also pay for; `invoiceIds` the period's own invoices.
 *
 * The balance is what was granted, less what earlier invoices drew. Metronome dates an invoice's draw-down at the end
 * of that invoice's period (November's at 1 December 00:00, seen in a sandbox 2026-12-09), the first instant of the
 * next: it counts by its invoice, not its date. This period's own invoices' draw-downs (dated at its end, or later
 * for a draft) are what the check compares, so they are left out.
 */
export function contractTerms(contracts: MetronomeContract[], opts: { period: { start: string; end: string }; product?: string; productTags?: string[]; model: PricingModel; otherCharges: boolean; invoiceIds?: string[] }): ContractTerms {
  const start = Date.parse(opts.period.start);
  const end = Date.parse(opts.period.end);
  const live = contracts.filter((c) => !c.archived_at && overlaps(c.starting_at, c.ending_before, start, end));
  if (live.length === 0) return {};
  const out: ContractTerms = {};
  if (live.length > 1) {
    out.priceUnknown = `${live.length} Metronome contracts cover the period`;
    out.creditNotChecked = out.priceUnknown;
    return out;
  }
  const contract = live[0]!;

  // ---- Overrides ----
  const overrides = (contract.overrides ?? []).filter((o) => overlaps(o.starting_at, o.ending_before, start, end));
  const why = (o: MetronomeOverride, reason: string) => `Metronome contract ${contract.id} has override ${o.id}, ${reason}, which Kirbege does not model`;
  const overwrites: MetronomeOverride[] = [];
  const multipliers: MetronomeOverride[] = [];
  const tiered: MetronomeOverride[] = [];
  // Does an override apply to this plan's product? Measured in a sandbox (2026-12-09): Metronome mirrors product_id
  // and applicable_product_tags into override_specifiers, one specifier per tag; an override applies when any
  // specifier matches; within a specifier every field must match, so product_tags [a, b] needs both tags on the
  // product. Specifiers on anything else (pricing groups, commits, billing frequency, exclusions) cannot be matched.
  const READ = new Set(['product_id', 'product_tags']);
  const empty = (v: unknown) => v == null || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0) || v === false;
  const matches = (s: Record<string, unknown>): boolean | null => {
    if (Object.entries(s).some(([k, v]) => !READ.has(k) && !empty(v))) return null;
    const tags = (s.product_tags as string[] | null | undefined) ?? [];
    if (tags.length && !opts.productTags) return null;
    // With no metronome.product on the plan, a product-targeted override may or may not be for this usage: unknown,
    // never "does not apply" (which would price the customer at list and report their discount as a loss).
    if (s.product_id && !opts.product) return null;
    if (s.product_id && s.product_id !== opts.product) return false;
    return tags.every((t) => opts.productTags!.includes(t));
  };
  for (const o of overrides) {
    let specs: Record<string, unknown>[] = o.override_specifiers ?? [];
    if (!specs.length && o.product?.id) specs = [{ product_id: o.product.id }];
    if (!specs.length && (o.applicable_product_tags ?? []).length) specs = o.applicable_product_tags!.map((t) => ({ product_tags: [t] }));
    const results = specs.map(matches);
    const applies = !specs.length ? null : results.some((r) => r === true) ? true : results.some((r) => r === null) ? null : false;
    if (applies === false) continue;
    if (!opts.product) { out.priceUnknown = why(o, 'and the plan has no metronome.product to match it against'); break; }
    if (applies === null) { out.priceUnknown = why(o, opts.productTags || !specs.some((s) => ((s.product_tags as string[] | undefined) ?? []).length) ? 'targeted by specifiers other than products and tags' : 'targeted by product tags, and the product\'s tags were not read'); break; }
    if (ms(o.starting_at) > start || ms(o.ending_before) < end) { out.priceUnknown = why(o, 'starting or ending inside the period'); break; }
    if (o.is_commit_specific || (o.target ?? '').toUpperCase() === 'COMMIT_RATE') { out.priceUnknown = why(o, 'priced on usage drawn from a commit'); break; }
    if (o.entitled === false) { out.priceUnknown = why(o, 'that removes the entitlement'); break; }
    const type = (o.type ?? '').toUpperCase();
    if (type === 'OVERWRITE') overwrites.push(o);
    else if (type === 'MULTIPLIER') multipliers.push(o);
    else if (type === 'TIERED') tiered.push(o);
    else { out.priceUnknown = why(o, `of type ${o.type ?? 'unknown'}`); break; }
  }
  if (!out.priceUnknown && overwrites.length) {
    const dated = overwrites.every((o) => o.created_at);
    if (overwrites.length > 1 && !dated) out.priceUnknown = `Metronome contract ${contract.id} has ${overwrites.length} overwrite overrides without creation times, so which applies is not known`;
    else {
      const o = overwrites.slice().sort((a, b) => ms(a.created_at) - ms(b.created_at)).at(-1)!;
      let usage: ReturnType<typeof metronomeUsagePrice> | string;
      try { usage = o.overwrite_rate ? metronomeUsagePrice(o.overwrite_rate) : 'it has no rate'; } catch (err) { usage = (err as Error).message; }
      if (typeof usage === 'string') out.priceUnknown = why(o, `an overwrite Kirbege cannot read (${usage})`);
      else if (usage.currency !== opts.model.currency.toLowerCase()) out.priceUnknown = why(o, `an overwrite in ${usage.currency.toUpperCase()}`);
      else { out.usage = usage.usage; out.replacesAllowance = true; out.label = `contract ${contract.id} override ${o.id}`; }
    }
  } else if (!out.priceUnknown && multipliers.length + tiered.length) {
    // One override applies, never several (Metronome: "Overrides don't stack"). Which one depends on the contract's
    // prioritization, which the API does not return (seen in a sandbox): with one candidate there is no choice; with
    // several, only explicit priorities (tiered overrides require them) can decide, and they must differ.
    const all = [...multipliers, ...tiered];
    let chosen: MetronomeOverride | undefined;
    const mode = contract.multiplier_override_prioritization?.toUpperCase();
    if (multipliers.some((o) => typeof o.multiplier !== 'number' || o.multiplier < 0)) out.priceUnknown = `Metronome contract ${contract.id} has a multiplier override without a valid multiplier`;
    else if (all.length === 1) chosen = all[0];
    else if (mode === 'LOWEST_MULTIPLIER' && !tiered.length) chosen = multipliers.slice().sort((a, b) => a.multiplier! - b.multiplier!)[0];
    else if (mode === 'EXPLICIT' || tiered.length) {
      const ranked = all.slice().sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity));
      if (ranked[0]!.priority == null || ranked[0]!.priority === ranked[1]!.priority) out.priceUnknown = `Metronome contract ${contract.id} has ${all.length} multiplier or tiered overrides of equal or no priority, so which applies is not known`;
      else chosen = ranked[0];
    } else out.priceUnknown = `Metronome contract ${contract.id} has ${all.length} multiplier overrides, and which one applies depends on a prioritization Metronome's API does not return`;
    if (chosen && (chosen.type ?? '').toUpperCase() === 'TIERED') {
      // A free allowance or a cap makes the list price a tiered one, whatever its type says.
      const limit = opts.model.includedUnits !== undefined ? 'a free allowance' : opts.model.maxBillableUnits !== undefined ? 'a cap on billable units' : undefined;
      const t = limit ? `a tiered override on a list price with ${limit}` : tieredUsage(opts.model.usage, chosen.override_tiers ?? []);
      if (typeof t === 'string') out.priceUnknown = why(chosen, t);
      else { out.usage = t; out.label = `contract ${contract.id} tiered override ${chosen.id}`; }
    } else if (chosen) { out.usage = scaleUsage(opts.model.usage, chosen.multiplier!); out.label = `contract ${contract.id} override ${chosen.id} (× ${chosen.multiplier})`; }
  }

  // ---- Prepaid commits and credits: the balance at the start of the period ----
  const pots = [...(contract.commits ?? []), ...(contract.credits ?? []).map((c) => ({ ...c, type: c.type ?? 'CREDIT' }))].filter((c) => !c.archived_at);
  const currency = opts.model.currency.toLowerCase();
  let balanceMinor = 0;
  let counted = 0;
  let expires = Number.POSITIVE_INFINITY;
  const notChecked = (reason: string) => { out.creditNotChecked ??= reason; };
  const postpaid: MetronomeCommit[] = [];
  const own = new Set(opts.invoiceIds ?? []);
  for (const c of pots) {
    const label = `${(c.type ?? 'commit').toLowerCase()} ${c.name ? `"${c.name}" ` : ''}(${c.id})`;
    if ((c.type ?? '').toUpperCase() === 'POSTPAID') { postpaid.push(c); continue; }
    const sched = c.access_schedule;
    if (!sched) { notChecked(`${label} has no access schedule`); continue; }
    if ((sched.access_type ?? 'SPEND').toUpperCase() !== 'SPEND') { notChecked(`${label} is quantity-based`); continue; }
    const fiat = fiatOf(sched.credit_type);
    if (!fiat || fiat.currency !== currency) { notChecked(`${label} is in ${sched.credit_type?.name ?? 'an unknown credit type'}`); continue; }
    if ((c.applicable_product_tags ?? []).length || (c.specifiers ?? []).length) { notChecked(`${label} is limited by product tags or specifiers`); continue; }
    const ids = c.applicable_product_ids ?? [];
    if (ids.length && !opts.product) { notChecked(`${label} is limited to some products and the plan has no metronome.product`); continue; }
    if (ids.length && !ids.includes(opts.product!)) { notChecked(`${label} pays for other products, whose draw-downs share the invoices' credit lines`); continue; }
    if (!ids.length && opts.otherCharges) { notChecked(`${label} applies to every product and the invoices carry other charges it may pay for`); continue; }
    if (sched.schedule_items.some((s) => ms(s.starting_at) > start && ms(s.starting_at) < end)) { notChecked(`${label} grants credit during the period`); continue; }
    counted++;
    const open = sched.schedule_items.filter((s) => ms(s.starting_at) <= start && ms(s.ending_before) > start);
    if (open.length === 0) continue;
    if (!c.ledger) { notChecked(`${label} came without its ledger`); continue; }
    const segs = new Set(open.map((s) => s.id));
    let used = 0;
    let unreadable = '';
    for (const e of c.ledger) {
      const t = ms(e.timestamp);
      if (t >= end) continue;
      if (e.segment_id ? !segs.has(e.segment_id) : open.length > 1) { if (!e.segment_id) unreadable = `${e.type} without a segment`; continue; }
      if (/_SEGMENT_START$|_INITIAL_BALANCE$/.test(e.type)) continue;
      if (/_AUTOMATED_INVOICE_DEDUCTION$/.test(e.type) && typeof e.amount === 'number') {
        if (e.invoice_id ? own.has(e.invoice_id) : t >= start) continue; // this period's own draw-down
        used += Math.abs(e.amount);
        continue;
      }
      unreadable = e.type;
    }
    if (unreadable) { notChecked(`${label} has a ledger entry (${unreadable}) up to the period's end whose effect Kirbege does not model`); continue; }
    const amounts = [...open.map((s) => s.amount), used];
    if (amounts.some((a) => !Number.isInteger(a))) { notChecked(`${label} has amounts that are not whole cents`); continue; }
    balanceMinor += Math.max(0, open.reduce((s, x) => s + x.amount, 0) - used);
    for (const s of open) expires = Math.min(expires, ms(s.ending_before));
  }
  for (const c of postpaid) {
    const label = `postpaid commit ${c.name ? `"${c.name}" ` : ''}(${c.id})`;
    const skip = (reason: string) => { out.commitmentNotChecked ??= `${label} ${reason}`; };
    const sched = c.access_schedule;
    const ending = (sched?.schedule_items ?? []).filter((s) => ms(s.ending_before) > start && ms(s.ending_before) <= end);
    if (!ending.length) continue; // its term does not end in this period
    if ((sched!.access_type ?? 'SPEND').toUpperCase() !== 'SPEND') { skip('is quantity-based'); continue; }
    const fiat = fiatOf(sched!.credit_type);
    if (!fiat || fiat.currency !== currency) { skip(`is in ${sched!.credit_type?.name ?? 'an unknown credit type'}`); continue; }
    const ids = c.applicable_product_ids ?? [];
    if ((c.applicable_product_tags ?? []).length || (c.specifiers ?? []).length || ids.length !== 1 || ids[0] !== opts.product) { skip('counts spend on other products than the plan\'s, which this check does not add up'); continue; }
    if (!c.ledger) { skip('came without its ledger'); continue; }
    for (const s of ending) {
      if (ms(s.starting_at) > start) { skip('has a term that starts inside the period'); continue; }
      let usedBefore = 0;
      let trueUp = null as { amount: number; invoice?: string } | null;
      let odd = '';
      for (const e of c.ledger.filter((x) => x.segment_id === s.id)) {
        if (/_INITIAL_BALANCE$|_SEGMENT_START$/.test(e.type)) continue;
        if (/_AUTOMATED_INVOICE_DEDUCTION$/.test(e.type) && typeof e.amount === 'number') { if (!e.invoice_id || !own.has(e.invoice_id)) usedBefore += Math.abs(e.amount); continue; }
        if (/_TRUEUP$/.test(e.type) && typeof e.amount === 'number') { trueUp = { amount: Math.abs(e.amount) + (trueUp?.amount ?? 0), ...(e.invoice_id ? { invoice: e.invoice_id } : {}) }; continue; }
        odd = e.type;
      }
      if (odd) { skip(`has a ledger entry (${odd}) whose effect Kirbege does not model`); continue; }
      if (![s.amount, usedBefore, trueUp?.amount ?? 0].every(Number.isInteger)) { skip('has amounts that are not whole cents'); continue; }
      (out.commitments ??= []).push({ id: c.id, name: c.name ?? c.id, amountMinor: s.amount, termEnd: new Date(ms(s.ending_before)).toISOString(), usedBeforeMinor: usedBefore, trueUpMinor: trueUp?.amount ?? null, ...(trueUp?.invoice ? { trueUpInvoice: trueUp.invoice } : {}), priceRef: ids[0]! });
    }
  }
  if (out.creditNotChecked) return out;
  if (counted) out.credit = { balance: minorToMajor(String(balanceMinor), 2), ...(Number.isFinite(expires) && expires < end ? { expiresAt: new Date(expires).toISOString() } : {}) };
  return out;
}
