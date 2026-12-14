/**
 * Metronome side of revenue assurance: usage totals and invoices, normalized for reconcileRevenue.
 *
 * Shapes follow Metronome's API reference (read 2026-11-30). Two points are inferred from its examples and
 * not stated as rules, so they are checked rather than assumed:
 *   - fiat amounts are in cents when the credit type is named like "USD (cents)": any other credit type is
 *     not compared, and a non-integer amount stops that invoice from being compared;
 *   - invoice listing order: every page is read, so order does not matter.
 */
import { Decimal } from 'decimal.js';
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import type { MetronomeClient } from './client.js';

export class MetronomeReconcileError extends Error {
  override name = 'MetronomeReconcileError';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Page<T> { data: T[]; next_page: string | null }

/**
 * Maps the customer IDs in your ledger (usually the ingest aliases your app sends) to Metronome customer IDs.
 * A ledger ID that is already a Metronome ID is used as is.
 */
export async function resolveMetronomeCustomers(client: MetronomeClient, ids: string[]): Promise<{ map: Record<string, string>; warnings: string[] }> {
  const map: Record<string, string> = {};
  const warnings: string[] = [];
  for (const id of ids) {
    const found = await client.request<Page<{ id: string }>>('GET', '/v1/customers', { query: { ingest_alias: id, limit: 2 } });
    if (found.data.length === 1) map[id] = found.data[0]!.id;
    else if (found.data.length > 1) warnings.push(`Ingest alias "${id}" matches several Metronome customers; it was skipped.`);
    else if (UUID.test(id)) map[id] = id;
    else warnings.push(`"${id}" is not a Metronome customer ID or ingest alias; its usage and invoices could not be read.`);
  }
  return { map, warnings };
}

/**
 * The event property a billable metric adds up (its aggregation key), or null for a count. Verified against a
 * Metronome sandbox (2026-12-03): GET /v1/billable-metrics/{id} returns aggregation_type in lower case ("sum").
 */
/** A billable metric's quantity property (null for a count) and the event types it counts (event_type_filter). */
export async function fetchMetronomeMetric(client: MetronomeClient, billableMetric: string): Promise<{ quantityProperty: string | null; eventTypes: string[] }> {
  const res = await client.request<{ data: { aggregation_type?: string; aggregation_key?: string | null; event_type_filter?: { in_values?: string[] } } }>('GET', `/v1/billable-metrics/${encodeURIComponent(billableMetric)}`);
  const type = res.data.aggregation_type?.toLowerCase();
  return { quantityProperty: type && type !== 'count' && res.data.aggregation_key ? res.data.aggregation_key : null, eventTypes: res.data.event_type_filter?.in_values ?? [] };
}

export async function fetchMetronomeQuantityProperty(client: MetronomeClient, billableMetric: string): Promise<string | null> {
  const res = await client.request<{ data: { aggregation_type?: string; aggregation_key?: string | null } }>('GET', `/v1/billable-metrics/${encodeURIComponent(billableMetric)}`);
  const type = res.data.aggregation_type?.toLowerCase();
  return type && type !== 'count' && res.data.aggregation_key ? res.data.aggregation_key : null;
}

const midnight = (iso: string, flag: string) => {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms) || ms % 86_400_000 !== 0) throw new MetronomeReconcileError(`${flag} must be a UTC midnight for Metronome usage queries (got "${iso}")`);
  return new Date(ms).toISOString().replace('.000Z', 'Z');
};

/** What a billable metric counted for each customer in [start, end), keyed by the ledger's customer IDs. */
export async function fetchMetronomeUsage(
  client: MetronomeClient,
  billableMetric: string,
  customers: Record<string, string>,
  period: { start: string; end: string },
): Promise<Record<string, string>> {
  const startingOn = midnight(period.start, '--start');
  const endingBefore = midnight(period.end, '--end');
  const byUuid = new Map(Object.entries(customers).map(([ledgerId, uuid]) => [uuid, ledgerId]));
  const totals = new Map<string, Decimal>([...byUuid.values()].map((c) => [c, new Decimal(0)]));
  const uuids = [...byUuid.keys()];
  for (let i = 0; i < uuids.length; i += 100) {
    let next: string | null = null;
    do {
      const page: Page<{ customer_id: string; billable_metric_id: string; value: number | null }> = await client.request('POST', '/v1/usage', {
        query: next ? { next_page: next } : {},
        body: { starting_on: startingOn, ending_before: endingBefore, window_size: 'none', customer_ids: uuids.slice(i, i + 100), billable_metrics: [{ id: billableMetric }] },
      });
      for (const row of page.data) {
        const ledgerId = byUuid.get(row.customer_id);
        if (ledgerId === undefined || row.billable_metric_id !== billableMetric || row.value === null) continue;
        totals.set(ledgerId, totals.get(ledgerId)!.plus(String(row.value)));
      }
      next = page.next_page;
    } while (next);
  }
  return Object.fromEntries([...totals].map(([c, v]) => [c, v.toString()]));
}

/**
 * Like fetchMetronomeUsage, for a billable metric grouped by a key (dimensional pricing): what it counted per
 * value of the key, per customer. Metronome returns `groups` (value → number, null when nothing matched).
 */
export async function fetchMetronomeUsageGrouped(
  client: MetronomeClient,
  billableMetric: string,
  customers: Record<string, string>,
  period: { start: string; end: string },
  groupKey: string,
  values: string[],
): Promise<Record<string, Record<string, string>>> {
  if (values.length > 200) throw new MetronomeReconcileError('Metronome groups at most 200 values per query');
  const startingOn = midnight(period.start, '--start');
  const endingBefore = midnight(period.end, '--end');
  const byUuid = new Map(Object.entries(customers).map(([ledgerId, uuid]) => [uuid, ledgerId]));
  const out: Record<string, Record<string, Decimal>> = Object.fromEntries(values.map((v) => [v, Object.fromEntries([...byUuid.values()].map((c) => [c, new Decimal(0)]))]));
  const uuids = [...byUuid.keys()];
  for (let i = 0; i < uuids.length; i += 100) {
    let next: string | null = null;
    do {
      const page: Page<{ customer_id: string; billable_metric_id: string; value: number | null; groups?: Record<string, number | null> }> = await client.request('POST', '/v1/usage', {
        query: next ? { next_page: next } : {},
        body: { starting_on: startingOn, ending_before: endingBefore, window_size: 'none', customer_ids: uuids.slice(i, i + 100), billable_metrics: [{ id: billableMetric, group_by: { key: groupKey, values } }] },
      });
      for (const row of page.data) {
        const ledgerId = byUuid.get(row.customer_id);
        if (ledgerId === undefined || row.billable_metric_id !== billableMetric) continue;
        for (const [v, n] of Object.entries(row.groups ?? {})) {
          if (n === null) continue;
          (out[v] ??= {})[ledgerId] = (out[v]![ledgerId] ?? new Decimal(0)).plus(String(n));
        }
      }
      next = page.next_page;
    } while (next);
  }
  return Object.fromEntries(Object.entries(out).map(([v, m]) => [v, Object.fromEntries(Object.entries(m).map(([c, d]) => [c, d.toString()]))]));
}

interface MetronomeLine {
  name?: string;
  type?: string;
  product_id?: string;
  product_type?: string;
  quantity?: number | null;
  total: number;
  is_prorated?: boolean;
  starting_at?: string;
  ending_before?: string;
  credit_type?: { id: string; name: string };
  /** The commit or credit an applied_commit_or_credit line draws on. */
  applied_commit_or_credit?: { id: string; type?: string } | null;
  commit_type?: string | null;
  /** Dimensional pricing: the pricing group this line charges for, e.g. { image_type: "ultra" }. */
  pricing_group_values?: Record<string, string> | null;
}
export interface MetronomeInvoice {
  id: string;
  customer_id: string;
  status: string;
  type?: string;
  total: number;
  /** The contract (or plan) the invoice bills, when Metronome names it. */
  contract_id?: string | null;
  plan_id?: string | null;
  credit_type: { id: string; name: string };
  start_timestamp?: string;
  end_timestamp?: string;
  line_items: MetronomeLine[];
}

export interface MetronomePlanLink { plan: string; product: string }

export function metronomePlanLinks(file: TestFile): MetronomePlanLink[] {
  return Object.entries(file.plans).flatMap(([plan, p]) => (p.metronome?.product ? [{ plan, product: p.metronome.product }] : []));
}

/** "USD (cents)" → usd. Anything else (custom credits, dollars) is not a currency amount in minor units. */
export function currencyOf(creditType: { name: string }): string | null {
  const m = /^([A-Z]{3}) \(cents\)$/.exec(creditType.name.trim());
  return m ? m[1]!.toLowerCase() : null;
}

export function normalizeMetronomeInvoice(inv: MetronomeInvoice, ledgerCustomer: string, links: MetronomePlanLink[], opts: { dimensionKey?: string; fixedAsBaseFee?: boolean } = {}): { invoice: NormalizedInvoice | null; plans: string[]; warnings: string[] } {
  const warnings: string[] = [];
  const currency = currencyOf(inv.credit_type);
  if (currency === null) return { invoice: null, plans: [], warnings: [`Invoice ${inv.id} is in credit type "${inv.credit_type.name}", not a currency in cents; it is not compared.`] };
  const amounts = [inv.total, ...inv.line_items.map((l) => l.total)];
  if (amounts.some((a) => !Number.isInteger(a))) return { invoice: null, plans: [], warnings: [`Invoice ${inv.id} has amounts that are not whole cents; it is not compared.`] };
  // Whole, but past what a number holds exactly: JSON parsing has already rounded it, so it cannot be compared to the cent.
  if (amounts.some((a) => !Number.isSafeInteger(a))) return { invoice: null, plans: [], warnings: [`Invoice ${inv.id} has an amount above ${Number.MAX_SAFE_INTEGER} cents, too large to read exactly; it is not compared.`] };
  const plans = new Set<string>();
  // A postpaid commit's "applied" line is not in the invoice's total (measured in a sandbox 2026-12-09: usage 100.00,
  // applied −100.00, total 100.00): the usage is billed, and the commit only counts it. It is left out of the lines.
  const postpaidApplied = (l: MetronomeLine) => l.type === 'applied_commit_or_credit' && ((l.applied_commit_or_credit?.type ?? '').toUpperCase() === 'POSTPAID' || l.commit_type === 'PostpaidCommit');
  const lines: NormalizedInvoiceLine[] = inv.line_items.filter((l) => !postpaidApplied(l)).map((l, i) => {
    const isUsage = l.type === 'usage' || l.product_type === 'UsageProductListItem';
    const link = links.find((k) => k.product === l.product_id);
    let kind: NormalizedInvoiceLine['kind'] = 'other';
    if (l.credit_type && l.credit_type.id !== inv.credit_type.id) {
      warnings.push(`Invoice ${inv.id} line "${l.name ?? i}" is in another credit type; it is not compared.`);
    } else if (l.is_prorated) {
      warnings.push(`Invoice ${inv.id} line "${l.name ?? i}" is prorated; prorations are not compared.`);
    } else if (l.type === 'applied_commit_or_credit') {
      kind = 'credit';
    } else if (isUsage && (links.length === 0 || link)) {
      kind = 'usage';
      if (link) plans.add(link.plan);
    } else if (opts.fixedAsBaseFee && (l.type === 'scheduled' || l.type === 'subscription')) {
      // A migration check compares fixed charges with the old provider's subscription fee, not with a plan.
      kind = 'base_fee';
    }
    return {
      id: `${i + 1}`,
      kind,
      ...(l.name ? { description: l.name } : {}),
      ...(kind === 'usage' && l.quantity != null ? { quantity: String(l.quantity) } : {}),
      amountMinor: l.total,
      ...(l.starting_at && l.ending_before ? { period: { start: l.starting_at, end: l.ending_before } } : {}),
      ...(l.product_id ? { priceRef: l.product_id } : {}),
      ...(kind === 'usage' && opts.dimensionKey && l.pricing_group_values?.[opts.dimensionKey] ? { dimension: String(l.pricing_group_values[opts.dimensionKey]) } : {}),
    };
  });
  return {
    invoice: {
      id: inv.id,
      customer: ledgerCustomer,
      period: { start: inv.start_timestamp ?? lines[0]?.period?.start ?? '1970-01-01T00:00:00Z', end: inv.end_timestamp ?? lines[0]?.period?.end ?? '1970-01-01T00:00:00Z' },
      currency,
      status: inv.status.toLowerCase(), // DRAFT, FINALIZED, VOID: lower case like every other provider
      ...(inv.contract_id ?? inv.plan_id ? { subscription: (inv.contract_id ?? inv.plan_id)! } : {}),
      lines,
      totalMinor: inv.total,
      source: 'metronome',
    },
    plans: [...plans],
    warnings,
  };
}

/**
 * Reads each customer's invoices whose billing period starts on or after the period start (all pages), skips
 * void ones, and normalizes them. Without plan links, every usage line counts as this meter's usage.
 */
export async function fetchMetronomeInvoices(
  client: MetronomeClient,
  customers: Record<string, string>,
  period: { start: string; end: string },
  links: MetronomePlanLink[],
  opts: { dimensionKey?: string; fixedAsBaseFee?: boolean } = {},
): Promise<{ invoices: NormalizedInvoice[]; customerPlans: Record<string, string>; warnings: string[] }> {
  const invoices: NormalizedInvoice[] = [];
  const customerPlans: Record<string, string> = {};
  const warnings: string[] = [];
  if (links.length === 0) warnings.push('No plan has metronome.product set, so every usage line on the invoices is treated as this meter\'s usage.');
  warnings.push('Metronome fixed charges (scheduled, subscription) are not compared with the plan\'s base fee.');
  for (const [ledgerId, uuid] of Object.entries(customers)) {
    const seen = new Set<string>();
    let next: string | null = null;
    do {
      const page: Page<MetronomeInvoice> = await client.request('GET', `/v1/customers/${encodeURIComponent(uuid)}/invoices`, {
        query: { starting_on: period.start, limit: 100, ...(next ? { next_page: next } : {}) },
      });
      for (const inv of page.data) {
        if (inv.status === 'VOID') continue;
        // The list filter only bounds the start, so later periods (next month's draft) come back too.
        if (inv.start_timestamp && Date.parse(inv.start_timestamp) >= Date.parse(period.end)) continue;
        // ...and a period that ended when this one starts (last month's invoice) is not this period's either.
        if (inv.end_timestamp && Date.parse(inv.end_timestamp) <= Date.parse(period.start)) continue;
        const n = normalizeMetronomeInvoice(inv, ledgerId, links, opts);
        warnings.push(...n.warnings);
        if (!n.invoice) continue;
        invoices.push(n.invoice);
        n.plans.forEach((p) => seen.add(p));
        if (inv.status === 'DRAFT') warnings.push(`Invoice ${inv.id} for ${ledgerId} is still a draft; its amounts may change.`);
      }
      next = page.next_page;
    } while (next);
    if (seen.size === 1) customerPlans[ledgerId] = [...seen][0]!;
    else if (seen.size > 1 && !opts.dimensionKey) warnings.push(`${ledgerId}'s invoices bill several plans (${[...seen].join(', ')}); it is priced with the default plan. Map it with --customer-plans.`);
  }
  return { invoices, customerPlans, warnings };
}

/** Every customer with the fields a mapping could use (id, ingest aliases, external_id, name, custom fields). */
export async function listMetronomeCustomersForMapping(client: MetronomeClient): Promise<import('@kirbege/core').ProviderCustomer[]> {
  const out: import('@kirbege/core').ProviderCustomer[] = [];
  let next: string | null | undefined;
  do {
    const page = await client.request<{ data: { id: string; name?: string; external_id?: string | null; ingest_aliases?: string[]; archived_at?: string | null; custom_fields?: Record<string, string> }[]; next_page?: string | null }>(
      'GET', '/v1/customers', { query: { limit: 100, ...(next ? { next_page: next } : {}) } },
    );
    for (const c of page.data) {
      if (c.archived_at) continue;
      const fields: Record<string, string[]> = {};
      if (c.ingest_aliases?.length) fields.ingest_alias = c.ingest_aliases;
      if (c.external_id) fields.external_id = [c.external_id];
      if (c.name) fields.name = [c.name];
      for (const [k, v] of Object.entries(c.custom_fields ?? {})) if (v) fields[`custom_fields.${k}`] = [v];
      out.push({ id: c.id, fields });
    }
    next = page.next_page;
  } while (next);
  return out;
}
