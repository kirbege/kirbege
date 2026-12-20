/**
 * Metronome side of revenue assurance: usage totals and invoices, normalized for reconcileRevenue.
 *
 * Shapes follow Metronome's API reference (read 2026-11-30). Two points are inferred from its examples and
 * not stated as rules, so they are checked rather than assumed:
 *   - fiat amounts are in cents when the credit type is named like "USD (cents)": any other credit type is
 *     not compared, and a non-integer amount stops that invoice from being compared;
 *   - invoice listing order: every page is read, so order does not matter.
 */
import { Decimal, isZero } from '@kirbege/core';
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { addMinor, LONGEST_BILLING_PERIOD_DAYS, plansBilled } from '@kirbege/core';
import { billsUnits, crossesEdge, heldInvoices, leftOutUsage, meterKind, type InvoiceRead, type MeterKind } from '@kirbege/providers';
import type { MetronomeClient } from './client.js';

export class MetronomeReconcileError extends Error {
  override name = 'MetronomeReconcileError';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Page<T> { data: T[]; next_page: string | null }

/**
 * Maps the customer IDs in your ledger (usually the ingest aliases your app sends) to Metronome customer IDs.
 * A ledger ID that is already a Metronome ID is used as is. `unresolved` is every other one, with why.
 *
 * A Metronome customer can have several aliases. When your records use more than one of them, Metronome still counts and
 * invoices them as one customer: its total is no single ID's, so none of them is in the map.
 */
export async function resolveMetronomeCustomers(client: MetronomeClient, ids: string[]): Promise<{ map: Record<string, string>; warnings: string[]; unresolved: Record<string, string> }> {
  const map: Record<string, string> = {};
  const unresolved: Record<string, string> = {};
  const warnings: string[] = [];
  for (const id of ids) {
    const found = await client.get<Page<{ id: string }>>('/v1/customers', { ingest_alias: id, limit: 2 });
    if (found.data.length === 1) map[id] = found.data[0]!.id;
    else if (found.data.length > 1) {
      unresolved[id] = 'their ingest alias matches several Metronome customers';
      warnings.push(`Ingest alias "${id}" matches several Metronome customers; it was skipped.`);
    } else if (UUID.test(id)) map[id] = id;
    else {
      unresolved[id] = 'no Metronome customer was found for this ID';
      warnings.push(`"${id}" is not a Metronome customer ID or ingest alias; its usage and invoices could not be read.`);
    }
  }
  const sharing = new Map<string, string[]>();
  for (const [id, uuid] of Object.entries(map)) sharing.set(uuid, [...(sharing.get(uuid) ?? []), id]);
  for (const [uuid, same] of sharing) {
    if (same.length < 2) continue;
    for (const id of same) {
      unresolved[id] = `${same.filter((x) => x !== id).join(', ')} ${same.length > 2 ? 'are' : 'is'} the same Metronome customer, which is counted and invoiced as one`;
      delete map[id];
    }
    warnings.push(`${same.join(', ')} are one Metronome customer (${uuid}): Metronome counts and invoices their usage together, so none of them is compared. Record their usage under one ID, or export it under one.`);
  }
  return { map, warnings, unresolved };
}

/**
 * The event property a billable metric adds up (its aggregation key), or null for a count. Verified against a
 * Metronome sandbox (2026-12-03): GET /v1/billable-metrics/{id} returns aggregation_type in lower case ("sum").
 */
/** A billable metric's quantity property (null for a count) and the event types it counts (event_type_filter). */
export async function fetchMetronomeMetric(client: MetronomeClient, billableMetric: string): Promise<{ quantityProperty: string | null; eventTypes: string[] }> {
  const res = await client.get<{ data: { aggregation_type?: string; aggregation_key?: string | null; event_type_filter?: { in_values?: string[] } } }>(`/v1/billable-metrics/${encodeURIComponent(billableMetric)}`);
  const type = res.data.aggregation_type?.toLowerCase();
  return { quantityProperty: type && type !== 'count' && res.data.aggregation_key ? res.data.aggregation_key : null, eventTypes: res.data.event_type_filter?.in_values ?? [] };
}

export async function fetchMetronomeQuantityProperty(client: MetronomeClient, billableMetric: string): Promise<string | null> {
  const res = await client.get<{ data: { aggregation_type?: string; aggregation_key?: string | null } }>(`/v1/billable-metrics/${encodeURIComponent(billableMetric)}`);
  const type = res.data.aggregation_type?.toLowerCase();
  return type && type !== 'count' && res.data.aggregation_key ? res.data.aggregation_key : null;
}

/**
 * How a billable metric counts: "sum", "count", "max", "unique" or "latest" (docs.metronome.com, the billable metric's
 * `aggregation_type`). Undefined where it gives none, as one written in SQL does, or where Metronome does not show the metric.
 */
export async function fetchMetronomeMetricKind(client: MetronomeClient, billableMetric: string): Promise<MeterKind | undefined> {
  try {
    const res = await client.get<{ data?: { aggregation_type?: string } }>(`/v1/billable-metrics/${encodeURIComponent(billableMetric)}`);
    return meterKind(res.data?.aggregation_type);
  } catch (err) {
    if ([403, 404].includes((err as { status?: number }).status ?? 0)) return undefined;
    throw err;
  }
}

const midnight = (iso: string, flag: string) => {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms) || ms % 86_400_000 !== 0) throw new MetronomeReconcileError(`${flag} must be a UTC midnight for Metronome usage queries (got "${iso}")`);
  return new Date(ms).toISOString().replace('.000Z', 'Z');
};

/**
 * What a billable metric counted for each customer in [start, end), keyed by the ledger's customer IDs. Metronome answers
 * with a row for each customer asked about, its value null when they used nothing (sandbox, 2026-12-15): a customer
 * with no row is left out, which is "not known", never 0.
 */
export async function fetchMetronomeUsage(
  client: MetronomeClient,
  billableMetric: string,
  customers: Record<string, string>,
  period: { start: string; end: string },
): Promise<Record<string, string>> {
  const startingOn = midnight(period.start, '--start');
  const endingBefore = midnight(period.end, '--end');
  const byUuid = new Map(Object.entries(customers).map(([ledgerId, uuid]) => [uuid, ledgerId]));
  const totals = new Map<string, Decimal>();
  const uuids = [...byUuid.keys()];
  for (let i = 0; i < uuids.length; i += 100) {
    let next: string | null = null;
    do {
      const page: Page<{ customer_id: string; billable_metric_id: string; value: number | null }> = await client.postQuery('/v1/usage', { starting_on: startingOn, ending_before: endingBefore, window_size: 'none', customer_ids: uuids.slice(i, i + 100), billable_metrics: [{ id: billableMetric }] }, next ? { next_page: next } : {});
      for (const row of page.data) {
        const ledgerId = byUuid.get(row.customer_id);
        if (ledgerId === undefined || row.billable_metric_id !== billableMetric) continue;
        totals.set(ledgerId, (totals.get(ledgerId) ?? new Decimal(0)).plus(String(row.value ?? 0)));
      }
      next = page.next_page;
    } while (next);
  }
  return Object.fromEntries([...totals].map(([c, v]) => [c, v.toString()]));
}

const GROUP_VALUES_PER_QUERY = 20;

/**
 * Like fetchMetronomeUsage, for a billable metric grouped by a key (dimensional pricing): what it counted per
 * value of the key, per customer. Metronome returns `groups` (value → number, null when nothing matched). A customer
 * with no row is under no value: not known, never 0.
 */
export async function fetchMetronomeUsageGrouped(
  client: MetronomeClient,
  billableMetric: string,
  customers: Record<string, string>,
  period: { start: string; end: string },
  groupKey: string,
  values: string[],
): Promise<Record<string, Record<string, string>>> {
  if (values.length > 200) throw new MetronomeReconcileError('At most 200 values of a group key are read from Metronome');
  const startingOn = midnight(period.start, '--start');
  const endingBefore = midnight(period.end, '--end');
  const byUuid = new Map(Object.entries(customers).map(([ledgerId, uuid]) => [uuid, ledgerId]));
  const out: Record<string, Record<string, Decimal>> = Object.fromEntries(values.map((v) => [v, {}]));
  const uuids = [...byUuid.keys()];
  for (let i = 0; i < uuids.length; i += 100) {
    // Twenty values a query. Metronome's sandbox refuses more (400 "Please supply between 1 and 20 group_by.values",
    // measured 2026-12-20, whatever the window), though its reference page says 200.
    for (let j = 0; j < values.length; j += GROUP_VALUES_PER_QUERY) {
      const asked = values.slice(j, j + GROUP_VALUES_PER_QUERY);
      let next: string | null = null;
      do {
        const page: Page<{ customer_id: string; billable_metric_id: string; value: number | null; groups?: Record<string, number | null> }> = await client.postQuery('/v1/usage', { starting_on: startingOn, ending_before: endingBefore, window_size: 'none', customer_ids: uuids.slice(i, i + 100), billable_metrics: [{ id: billableMetric, group_by: { key: groupKey, values: asked } }] }, next ? { next_page: next } : {});
        for (const row of page.data) {
          const ledgerId = byUuid.get(row.customer_id);
          if (ledgerId === undefined || row.billable_metric_id !== billableMetric) continue;
          for (const v of asked) out[v]![ledgerId] ??= new Decimal(0);
          for (const [v, n] of Object.entries(row.groups ?? {})) {
            if (n === null) continue;
            (out[v] ??= {})[ledgerId] = (out[v]![ledgerId] ?? new Decimal(0)).plus(String(n));
          }
        }
        next = page.next_page;
      } while (next);
    }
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
  issued_at?: string;
  line_items: MetronomeLine[];
}

/**
 * The time an invoice bills: its billing period; without one (a scheduled charge), its lines' own; without those, the
 * moment it was issued. Null when it says none of them.
 */
function invoiceTime(inv: MetronomeInvoice): { start: number; end: number } | null {
  if (inv.start_timestamp && inv.end_timestamp) return { start: Date.parse(inv.start_timestamp), end: Date.parse(inv.end_timestamp) };
  const timed = inv.line_items.filter((l) => l.starting_at && l.ending_before);
  if (timed.length > 0) return { start: Math.min(...timed.map((l) => Date.parse(l.starting_at!))), end: Math.max(...timed.map((l) => Date.parse(l.ending_before!))) };
  return inv.issued_at ? { start: Date.parse(inv.issued_at), end: Date.parse(inv.issued_at) + 1 } : null;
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

export function normalizeMetronomeInvoice(inv: MetronomeInvoice, ledgerCustomer: string, links: MetronomePlanLink[], opts: { dimensionKey?: string; fixedAsBaseFee?: boolean } = {}): { invoice: NormalizedInvoice | null; plans: string[]; warnings: string[]; /** This meter's usage is on it and was not read (a prorated line). */ usageLeftOut?: boolean } {
  const warnings: string[] = [];
  const currency = currencyOf(inv.credit_type);
  if (currency === null) return { invoice: null, plans: [], warnings: [`Invoice ${inv.id} is in credit type "${inv.credit_type.name}", not a currency in cents; it is not compared.`] };
  // Lines in another credit type are not money in the invoice's currency: their amounts are not read at all.
  const amounts = [inv.total, ...inv.line_items.filter((l) => !l.credit_type || l.credit_type.id === inv.credit_type.id).map((l) => l.total)];
  if (amounts.some((a) => !Number.isInteger(a))) return { invoice: null, plans: [], warnings: [`Invoice ${inv.id} has amounts that are not whole cents; it is not compared.`] };
  // Whole, but past what a number holds exactly: JSON parsing has already rounded it, so it cannot be compared to the cent.
  if (amounts.some((a) => !Number.isSafeInteger(a))) return { invoice: null, plans: [], warnings: [`Invoice ${inv.id} has an amount above ${Number.MAX_SAFE_INTEGER} cents, too large to read exactly; it is not compared.`] };
  const plans = new Set<string>();
  // A postpaid commit's "applied" line is not in the invoice's total (measured in a sandbox 2026-12-09: usage 100.00,
  // applied −100.00, total 100.00): the usage is billed, and the commit only counts it. It is left out of the lines.
  const postpaidApplied = (l: MetronomeLine) => l.type === 'applied_commit_or_credit' && ((l.applied_commit_or_credit?.type ?? '').toUpperCase() === 'POSTPAID' || l.commit_type === 'PostpaidCommit');
  const otherUnits = new Set<string>();
  let usageLeftOut = false;
  const lines: NormalizedInvoiceLine[] = inv.line_items.filter((l) => !postpaidApplied(l)).map((l, i) => {
    const isUsage = l.type === 'usage' || l.product_type === 'UsageProductListItem';
    const link = links.find((k) => k.product === l.product_id);
    let kind: NormalizedInvoiceLine['kind'] = 'other';
    // A line in another credit type than the invoice's is charged in a custom pricing unit, not in money: usage of
    // a linked product keeps its quantity, which is compared; no such line's amount is read as the invoice's
    // currency. (Metronome's guide: such usage is paid from commits in that unit, and what is left is converted to
    // money on a conversion line. Read 2026-12-14; the fields of those lines are not documented, so nothing more
    // is compared.)
    const unit = l.credit_type && l.credit_type.id !== inv.credit_type.id ? (l.credit_type.name || 'another credit type') : undefined;
    if (unit) {
      otherUnits.add(unit);
      if (isUsage && (links.length === 0 || link)) {
        if (l.is_prorated) usageLeftOut = true;
        else {
          kind = 'usage';
          if (link) plans.add(link.plan);
        }
      }
    } else if (l.is_prorated) {
      warnings.push(`Invoice ${inv.id} line "${l.name ?? i}" is prorated; prorations are not compared.`);
      if (isUsage && (links.length === 0 || link)) usageLeftOut = true;
    } else if (l.type === 'applied_commit_or_credit') {
      kind = 'credit';
    } else if (isUsage && (links.length === 0 || link)) {
      kind = 'usage';
      if (link) plans.add(link.plan);
    } else if (opts.fixedAsBaseFee && (l.type === 'scheduled' || l.type === 'subscription')) {
      // A migration check compares fixed charges with the old provider's subscription fee, not with a plan.
      kind = 'base_fee';
    }
    // Usage of a product no plan links: its line does not say which billable metric it counts.
    const unmatched = isUsage && links.length > 0 && !link && !isZero(l.quantity ?? 1);
    return {
      id: `${i + 1}`,
      kind,
      ...(l.name ? { description: l.name } : {}),
      ...((kind === 'usage' || kind === 'base_fee') && l.quantity != null ? { quantity: String(l.quantity) } : {}),
      amountMinor: unit ? 0 : l.total,
      ...(unit ? { amountUnit: unit } : {}),
      ...(l.starting_at && l.ending_before ? { period: { start: l.starting_at, end: l.ending_before } } : {}),
      ...(l.product_id ? { priceRef: l.product_id } : {}),
      ...(unmatched ? { unmatchedUsage: 'unknown' as const } : {}),
      ...(kind === 'other' && l.type === 'subscription' ? { origin: 'subscription' as const } : {}),
      ...(kind === 'usage' && opts.dimensionKey && l.pricing_group_values?.[opts.dimensionKey] ? { dimension: String(l.pricing_group_values[opts.dimensionKey]) } : {}),
    };
  });
  if (otherUnits.size > 0) warnings.push(`Invoice ${inv.id} has lines charged in ${[...otherUnits].map((u) => `"${u}"`).join(', ')}, not in ${currency.toUpperCase()}: their quantities are compared, their amounts are not.`);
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
      creditNotesUnread: true, source: 'metronome',
    },
    plans: [...plans],
    warnings,
    ...(usageLeftOut ? { usageLeftOut } : {}),
  };
}

/**
 * Reads each customer's invoices whose billing period overlaps the period (all pages), skips void ones, and normalizes
 * them. Without plan links, every usage line counts as this meter's usage. Metronome lists only the invoices that start
 * on or after a time (measured in a sandbox, 2026-12-16), so the list is asked for from well before the period: one that
 * bills 15 December to 15 January holds usage of January, and a run that does not see it would say that no invoice
 * bills that usage. Its usage cannot be split at the edge, so the customer is held back.
 */
export async function fetchMetronomeInvoices(
  client: MetronomeClient,
  customers: Record<string, string>,
  period: { start: string; end: string },
  links: MetronomePlanLink[],
  opts: { dimensionKey?: string; fixedAsBaseFee?: boolean } = {},
): Promise<InvoiceRead> {
  const invoices: NormalizedInvoice[] = [];
  /** Charges scheduled on later invoices: one may be for usage this period's invoice lacks (engine/by-hand.ts in core). */
  const later: NormalizedInvoice[] = [];
  const plans = plansBilled('Metronome', links.map((l) => ({ plan: l.plan, usage: l.product })));
  const warnings: string[] = [];
  // Customers with an invoice for the period that was not read, or whose usage on it was not (AssuranceInput.invoicesHeldBack).
  const { heldBack, hold } = heldInvoices();
  if (links.length === 0) warnings.push('No plan has metronome.product set, so every usage line on the invoices is treated as this meter\'s usage.');
  warnings.push('Metronome fixed charges (scheduled, subscription) are not compared with the plan\'s base fee.');
  const since = new Date(Date.parse(period.start) - LONGEST_BILLING_PERIOD_DAYS * 86_400_000).toISOString().replace('.000Z', 'Z');
  for (const [ledgerId, uuid] of Object.entries(customers)) {
    const leftOut = leftOutUsage('Metronome', ledgerId, period);
    let next: string | null = null;
    do {
      const page: Page<MetronomeInvoice> = await client.get(`/v1/customers/${encodeURIComponent(uuid)}/invoices`, { starting_on: since, limit: 100, ...(next ? { next_page: next } : {}) });
      for (const inv of page.data) {
        if (inv.status === 'VOID') continue;
        // The list filter only bounds the start, and from earlier than the run: later periods (next month's draft) come
        // back too, and so does every period that ended before this one starts, or when it does.
        const time = invoiceTime(inv);
        if (time && time.start >= Date.parse(period.end) && !opts.fixedAsBaseFee) {
          const at = inv.line_items.flatMap((l, i) => (l.type === 'scheduled' && l.total > 0 ? [i] : []));
          const { invoice } = normalizeMetronomeInvoice({ ...inv, line_items: at.map((i) => inv.line_items[i]!) }, ledgerId, links, opts);
          const lines = (invoice?.lines ?? []).flatMap((l, i) => (l.amountUnit ? [] : [{ ...l, id: `${at[i]! + 1}` }]));
          const iso = (t: number) => new Date(t).toISOString().replace('.000Z', 'Z');
          if (invoice && lines.length) later.push({ ...invoice, period: { start: iso(time.start), end: iso(time.end) }, lines, totalMinor: lines.reduce((s, l) => addMinor(s, l.amountMinor), 0) });
        }
        if (time && (time.start >= Date.parse(period.end) || time.end <= Date.parse(period.start))) continue;
        const n = normalizeMetronomeInvoice(inv, ledgerId, links, opts);
        warnings.push(...n.warnings);
        if (!n.invoice) { hold(ledgerId, `invoice ${inv.id} could not be read`); continue; }
        if (n.usageLeftOut) hold(ledgerId, `invoice ${inv.id} has prorated usage, which is not read`);
        for (const l of n.invoice.lines) {
          if ((l.kind !== 'usage' && !l.unmatchedUsage) || !billsUnits(l.quantity)) continue;
          const span = l.period ?? n.invoice.period;
          leftOut.note(inv.id, Date.parse(span.start), Date.parse(span.end), l.kind === 'usage');
        }
        invoices.push(n.invoice);
        for (const l of n.invoice.lines) {
          const span = l.period ?? n.invoice.period;
          if (l.kind === 'usage' && l.priceRef && Date.parse(span.start) < Date.parse(period.end) && Date.parse(span.end) > Date.parse(period.start)) plans.bills(ledgerId, l.priceRef, { quantity: l.quantity ?? null });
        }
        if (inv.status === 'DRAFT') warnings.push(`Invoice ${inv.id} for ${ledgerId} is still a draft; its amounts may change.`);
      }
      next = page.next_page;
    } while (next);
    // A migration check compares every line that reaches into the period, on both sides: nothing is left out there.
    if (!opts.fixedAsBaseFee) leftOut.settle(invoices.some((i) => i.customer === ledgerId && i.lines.some((l) => l.kind === 'usage' && !crossesEdge(Date.parse((l.period ?? i.period).start), Date.parse((l.period ?? i.period).end), period))), hold, warnings);
  }
  return { invoices: [...invoices, ...later], ...plans.settle(invoices.map((i) => i.customer)), warnings, heldBack };
}

/** Every customer with the fields a mapping could use (id, ingest aliases, external_id, name, custom fields). */
export async function listMetronomeCustomersForMapping(client: MetronomeClient): Promise<import('@kirbege/core').ProviderCustomer[]> {
  const out: import('@kirbege/core').ProviderCustomer[] = [];
  let next: string | null | undefined;
  do {
    const page = await client.get<{ data: { id: string; name?: string; external_id?: string | null; ingest_aliases?: string[]; archived_at?: string | null; custom_fields?: Record<string, string> }[]; next_page?: string | null }>(
      '/v1/customers', { limit: 100, ...(next ? { next_page: next } : {}) },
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
