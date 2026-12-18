/**
 * Lago, read-only: what a billable metric counted per customer, and the invoices. From Lago's OpenAPI
 * specification (getlago/lago-openapi, read 2026-12-01).
 *
 *   - Customers are Lago's `external_customer_id`: the IDs your app already uses, so no mapping is needed.
 *   - Usage is per subscription: `GET /customers/{id}/past_usage` for closed periods, `current_usage` for the
 *     open one, summing `charges_usage[].units` of the billable metric. Lago reports a period's end inclusively
 *     (…T23:59:59Z); Kirbege periods end exclusively.
 *   - Invoices: listed with `GET /invoices?external_customer_id=…` and read one by one (`GET /invoices/{id}`)
 *     for their fees. Fees are matched to the period by their own from_date/to_date: Lago bills usage in arrears,
 *     so January's usage is on the invoice issued in February, beside February's subscription fee.
 *   - Amounts are integers in the currency's minor unit (`amount_cents`).
 *   - Progressive billing (docs.getlago.com/guide/plans/progressive-billing, read 2026-12-16): a plan with usage
 *     thresholds gets an invoice of type `progressive_billing` when one is reached, for all the usage so far less what
 *     such an invoice billed before. The period's own invoice then bills the whole period and takes off what they billed
 *     (`progressive_billing_credit_amount_cents`). So the period's usage is on its own invoice alone, and the others hold
 *     part of it a second time. Not run against a Lago with thresholds.
 *
 * Checked against Lago's own source (getlago/lago-api, commit 1833318, 2026-12-01):
 *   - past_usage is built from the charge fees of each invoiced period (PastUsageQuery, PastUsageSerializer),
 *     so for closed periods it is what Lago invoiced, not a separate count of events; current_usage is computed
 *     from events. The report says which one was used.
 *   - past_usage has an entry for every invoice with usage dates, not for every period (PastUsageQuery, v1.57.0, read
 *     2026-12-16): a progressive invoice's entry holds the usage up to the threshold, and one for a charge billed in
 *     advance holds one event. Both carry the dates of the whole period. The invoice (`lago_invoice_id`) says which it
 *     is, in `invoice_type` and `billing_periods[].invoicing_reason`, so each entry read is looked up there.
 *   - Fee dates come from DateTime#iso8601 ("…T23:59:59+00:00", end of day): read with inclusiveEnd.
 *   - Units are BigDecimals serialized as strings ("1200.0", "0.12e4"): read with decimal.js.
 *   - A charge can have a minimum of its own (`min_amount_cents`): where its usage comes to less, the invoice has a second
 *     fee of the same charge for the difference, with 1 unit and `lago_true_up_parent_fee_id` (CreateTrueUpService,
 *     v1.57.0, read 2026-12-16). past_usage adds that unit to the metric's: it is taken off again. Its entries are one
 *     for each charge (ChargeUsageSerializer groups the fees by charge and names it in `charge.lago_id`), and the top-up
 *     is a copy of its charge's fee, with the same `lago_charge_id` (FeeSerializer; both v1.57.0, read 2026-12-16): where
 *     a plan has two charges on one metric, its unit is in the entry of its own charge alone.
 *   - Prepaid credits (a wallet) are taken off the whole invoice after tax and credit notes
 *     (`prepaid_credit_amount_cents`); a wallet can be limited to some fees, and the invoice does not say which it paid.
 *   - Fee types also include `product` and `credit_purchase`, newer than the specification: read as "other".
 */
import { Decimal } from '@kirbege/core';
import type { NormalizedInvoice, NormalizedInvoiceLine, TestFile } from '@kirbege/core';
import { ReadOnlyClient, billedAhead, billsUnits, heldInvoices, inclusiveEnd, lagoDigits, leftOutUsage, ms, shareByAmount, type ClientOptions, subscriptionOf, uncovered, type InvoiceRead, type UsageRead, usageTally, meterKind, type MeterKind } from './http.js';
import { LONGEST_BILLING_PERIOD_DAYS, addMinor, exactMinor, plansBilled } from '@kirbege/core';

export const lagoClient = (key: string | undefined, opts: ClientOptions = {}) =>
  new ReadOnlyClient('Lago', key, 'LAGO_API_KEY', 'https://api.getlago.com/api/v1', opts);

interface Meta { next_page?: number | null }
interface LagoSubscription { external_id: string; status: string; plan_code: string; started_at?: string | null; terminated_at?: string | null }
interface ChargeUsage { units: string; amount_cents: number; billable_metric: { code: string }; charge?: { lago_id?: string | null } | null; grouped_usage?: { units: string; grouped_by: Record<string, string | null> }[]; filters?: { units: string; values: Record<string, string[]> | null }[] }
interface UsagePeriod { from_datetime: string; to_datetime: string; currency: string; charges_usage: ChargeUsage[]; lago_invoice_id?: string | null }

export interface LagoPlanLink { plan: string; billableMetric: string; planCode?: string }

/** Plans with a `lago:` link. */
export function lagoPlanLinks(file: TestFile): LagoPlanLink[] {
  return Object.entries(file.plans).flatMap(([plan, p]) => (p.lago?.billableMetric ? [{ plan, billableMetric: p.lago.billableMetric, ...(p.lago.plan ? { planCode: p.lago.plan } : {}) }] : []));
}

async function all<T>(client: ReadOnlyClient, path: string, key: string, query: Record<string, string | number | string[]> = {}): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; ; ) {
    const res = await client.get<Record<string, unknown> & { meta?: Meta }>(path, { ...query, page, per_page: 100 });
    out.push(...((res[key] as T[] | undefined) ?? []));
    if (!res.meta?.next_page) return out;
    page = res.meta.next_page;
  }
}

const iso = (t: number) => new Date(t).toISOString().replace('.000Z', 'Z');
const inside = (from: string, to: string, period: { start: string; end: string }) => ms(from) >= ms(period.start) && inclusiveEnd(to) <= ms(period.end);
const overlaps = (from: string, to: string, period: { start: string; end: string }) => ms(from) < ms(period.end) && inclusiveEnd(to) > ms(period.start);

/** The top-up to a charge's own minimum, written as a fee of the charge with 1 unit: money, and no usage. */
const isTopUp = (f: LagoFee) => Boolean(f.lago_true_up_parent_fee_id);

/**
 * How much of its period the invoice behind a past_usage entry bills: all of it (the period's own invoice), the usage up
 * to a threshold ('ahead', progressive billing), or one event or a few ('in_advance'). Null when Lago does not show the
 * invoice: one for nothing can be closed without being issued, and is then not found. With it, the fees on the invoice
 * that top up a charge's minimum: past_usage counts each as a unit.
 */
async function billedBy(client: ReadOnlyClient, invoiceId: string | null | undefined, subscription: string): Promise<{ by: 'all' | 'ahead' | 'in_advance'; topUps: LagoFee[] } | null> {
  if (!invoiceId) return null;
  let inv: LagoInvoice;
  try {
    inv = (await client.get<{ invoice: LagoInvoice }>(`/invoices/${encodeURIComponent(invoiceId)}`)).invoice;
  } catch (err) {
    if ((err as { status?: number }).status === 404) return null;
    throw err;
  }
  const reasons = (inv.billing_periods ?? []).filter((p) => p.external_subscription_id === subscription).map((p) => p.invoicing_reason ?? '');
  const topUps = (inv.fees ?? []).filter((f) => isTopUp(f) && (!f.external_subscription_id || f.external_subscription_id === subscription));
  if (inv.invoice_type === 'progressive_billing' || reasons.includes('progressive_billing')) return { by: 'ahead', topUps };
  return { by: inv.invoice_type === 'advance_charges' || reasons.some((r) => r.startsWith('in_advance_charge')) ? 'in_advance' : 'all', topUps };
}

/**
 * How a billable metric counts (`aggregation_type`; docs.getlago.com/api-reference/billable-metrics/get-specific, read
 * 2026-12-17). A `recurring` one carries its units over from one period to the next, so it counts more than the period's
 * events. Undefined where Lago does not show the metric.
 */
export async function fetchLagoMeterKind(client: ReadOnlyClient, code: string): Promise<MeterKind | undefined> {
  try {
    const { billable_metric: m } = await client.get<{ billable_metric?: { aggregation_type?: string; recurring?: boolean } }>(`/billable_metrics/${encodeURIComponent(code)}`);
    return m?.recurring ? { kind: 'other', words: 'carries its units over from one period to the next' } : meterKind(m?.aggregation_type);
  } catch (err) {
    if ([403, 404].includes((err as { status?: number }).status ?? 0)) return undefined;
    throw err;
  }
}

/**
 * What a billable metric counted for each customer in the period. A Lago billing period that only partly
 * overlaps the reconciliation period (anniversary billing, a mid-month start) is not summed: it is named in a
 * warning, because its units cannot be split by day.
 */
export async function fetchLagoUsage(
  client: ReadOnlyClient,
  billableMetric: string,
  customers: string[],
  period: { start: string; end: string },
  opts: { now?: Date; dimensionKey?: string } = {},
): Promise<UsageRead> {
  const tally = usageTally('Lago', customers);
  tally.counts(await fetchLagoMeterKind(client, billableMetric));
  // Which kind of Lago usage was summed: past_usage (what Lago invoiced) or current_usage (live, from events).
  const used = { past: false, current: false };
  const now = (opts.now ?? new Date()).getTime();
  for (const customer of customers) {
    let subs: LagoSubscription[];
    try {
      subs = await all<LagoSubscription>(client, '/subscriptions', 'subscriptions', { external_customer_id: customer, 'status[]': ['active', 'terminated'] });
    } catch (err) {
      if ((err as { status?: number }).status === 404) { tally.unknown(customer, 'no such Lago customer', `Lago has no customer "${customer}"; their usage could not be read and is not compared.`); continue; }
      throw err;
    }
    // The time each subscription ran inside the period: what a count of 0 needs an answer for.
    const ran = subs.map((s) => ({ id: s.external_id, from: Math.max(ms(period.start), s.started_at ? ms(s.started_at) : ms(period.start)), to: Math.min(ms(period.end), s.terminated_at ? ms(s.terminated_at) : ms(period.end)) })).filter((s) => s.to > s.from);
    if (ran.length === 0) {
      tally.unknown(customer, subs.length ? 'no Lago subscription in this period' : 'no Lago subscription', `${customer} has no Lago subscription${subs.length ? ' in this period' : ''}: their usage is not compared (check the customer ID; if it is right, nothing bills their usage).`);
      continue;
    }
    const gaps: string[] = [];
    // Once per external ID: a plan change ends one subscription and starts another under the same one, and Lago is asked by it.
    for (const id of new Set(ran.map((s) => s.id))) {
      const sub = subs.find((s) => s.external_id === id && s.status === 'active') ?? subs.find((s) => s.external_id === id)!;
      const have: { from: number; to: number }[] = [];
      const periods: (UsagePeriod & { current?: boolean })[] = [];
      const listed = new Set<string>();
      tally.part(customer, sub.external_id);
      const spanOf = (p: UsagePeriod) => `${ms(p.from_datetime)}/${ms(p.to_datetime)}`;
      // The open period: Lago counts all of it from its events, and what invoices billed of it so far is in that count.
      let open: string | undefined;
      const said = new Set<string | null>();
      const past = await all<UsagePeriod>(client, `/customers/${encodeURIComponent(customer)}/past_usage`, 'usage_periods', { external_subscription_id: sub.external_id, billable_metric_code: billableMetric, periods_count: 24 });
      periods.push(...past);
      if (sub.status === 'active' && ms(period.end) > now - 86_400_000 * 40) {
        try {
          const cur = await client.get<{ customer_usage: UsagePeriod }>(`/customers/${encodeURIComponent(customer)}/current_usage`, { external_subscription_id: sub.external_id });
          periods.push({ ...cur.customer_usage, current: true });
          open = spanOf(cur.customer_usage);
        } catch (err) {
          if ((err as { status?: number }).status !== 404) throw err;
        }
      }
      for (const p of periods) {
        if (!overlaps(p.from_datetime, p.to_datetime, period)) continue;
        let topUps: LagoFee[] = [];
        const when = `${p.from_datetime} – ${p.to_datetime} (subscription ${sub.external_id})`;
        if (!p.current) {
          if (open === spanOf(p)) continue;
          const uses = (p.charges_usage ?? []).some((c) => c.billable_metric?.code === billableMetric && billsUnits(c.units));
          const invoice = inside(p.from_datetime, p.to_datetime, period) ? await billedBy(client, p.lago_invoice_id, sub.external_id) : { by: 'all' as const, topUps: [] };
          const by = invoice?.by ?? null;
          topUps = (invoice?.topUps ?? []).filter((f) => f.item.code === billableMetric);
          // Part of the period, billed ahead of the period's own invoice, which bills all of it: that one is read, or none is.
          if (by === 'ahead' || (by === 'in_advance' && !uses)) continue;
          if (by !== 'all') {
            have.push({ from: ms(p.from_datetime), to: inclusiveEnd(p.to_datetime) });
            // Said once: there can be an entry for every event.
            const [why, says] = by === null
              ? ['Lago does not show the invoice their usage was read from', `Lago lists ${customer}'s usage for ${when} and does not show the invoice it comes from (one for 0.00 can be left unissued), so whether that is all of the period's usage is not known: their usage is not compared.`]
              : ['Lago bills this usage in advance, event by event', `Lago bills ${customer}'s ${billableMetric} for ${when} in advance, on an invoice for each event or group of events: no one invoice holds the period's usage, so it is not compared.`];
            tally.unknown(customer, why, said.has(by) ? undefined : says);
            said.add(by);
            continue;
          }
          if (listed.has(spanOf(p))) {
            tally.unknown(customer, 'Lago lists the same usage period more than once', `Lago lists ${customer}'s usage for ${when} more than once, each time from an invoice for the whole period: which one stands is not known, so their usage is not compared.`);
            continue;
          }
          listed.add(spanOf(p));
        }
        have.push({ from: ms(p.from_datetime), to: inclusiveEnd(p.to_datetime) });
        // A billing period that only partly overlaps this run (anniversary billing) cannot be split: the total is unknown.
        if (!inside(p.from_datetime, p.to_datetime, period)) {
          tally.unknown(customer, 'Lago\'s billing period does not line up with this run\'s period', `Lago bills ${customer} (subscription ${sub.external_id}) for ${p.from_datetime} – ${p.to_datetime}, which only partly overlaps the period: ${customer}'s usage is not compared. Reconcile the same billing periods.`);
          continue;
        }
        for (const c of p.charges_usage ?? []) {
          if (c.billable_metric?.code !== billableMetric) continue;
          used[p.current ? 'current' : 'past'] = true;
          // A top-up's unit is in the entry of its own charge, and is taken off there, once: a second charge on the
          // metric has none of it. Where Lago does not name the charge on both, the first entry takes it.
          const own = topUps.filter((f) => !f.lago_charge_id || !c.charge?.lago_id || f.lago_charge_id === c.charge.lago_id);
          topUps = topUps.filter((f) => !own.includes(f));
          // Grouped by the dimension's key: the groups are the units, and what no group names stands beside them.
          const added = (fees: LagoFee[]) => fees.reduce((s, f) => s.plus(f.units), new Decimal(0));
          let rest = new Decimal(c.units).minus(added(own));
          for (const g of opts.dimensionKey ? c.grouped_usage ?? [] : []) {
            const v = g.grouped_by?.[opts.dimensionKey!];
            if (v === undefined || v === null) continue;
            const units = new Decimal(g.units).minus(added(own.filter((f) => f.item.grouped_by?.[opts.dimensionKey!] === v)));
            tally.add(customer, units, v, sub.external_id);
            rest = rest.minus(units);
          }
          tally.add(customer, rest, undefined, sub.external_id);
        }
      }
      for (const g of uncovered(ran.filter((s) => s.id === id), have)) gaps.push(`${iso(g.from)} to ${iso(g.to)}`);
    }
    // past_usage holds invoiced periods only, the latest 24, and current_usage the open one: between a period's end and
    // its invoice, Lago reports its usage in neither.
    tally.ran(customer, ran, period);
    if (gaps.length) tally.unknown(customer, `Lago reports no usage for ${gaps.join(', ')}`, `Lago reports no usage for ${customer} from ${gaps.join(', ')}: a period that has ended is read from its invoice, which may not exist yet or be further back than the 24 periods Kirbege reads. Their usage is not compared.`);
    else tally.read(customer);
  }
  const note = used.past && used.current ? 'invoiced periods as Lago invoiced them, the open period as Lago counts it now'
    : used.past ? 'closed periods as Lago invoiced them' : used.current ? 'the open period as Lago counts it now' : undefined;
  return tally.done(note);
}

interface LagoFee {
  lago_id?: string | null; amount_cents: number; units: string; from_date?: string | null; to_date?: string | null; description?: string | null;
  /** The charge the fee is of. */
  lago_charge_id?: string | null;
  /** On the top-up to a charge's own minimum: the fee of the charge's usage. */
  lago_true_up_parent_fee_id?: string | null;
  invoiceable?: boolean;
  external_subscription_id?: string | null;
  lago_subscription_id?: string | null;
  /** What the invoice's coupons take off this fee, in the minor unit, with decimals (and what a progressive invoice billed of it before). */
  precise_coupons_amount_cents?: string | number | null;
  item: { type: 'charge' | 'fixed_charge' | 'add_on' | 'subscription' | 'credit' | 'commitment'; code: string; name: string; invoice_display_name?: string; grouped_by?: Record<string, string | null> | null };
}
interface LagoInvoice {
  lago_id: string; number: string; issuing_date: string; currency: string; status: string; invoice_type: string;
  coupons_amount_cents: number; credit_notes_amount_cents: number; taxes_amount_cents: number; total_amount_cents: number;
  /** What the customer's wallets paid of it, after everything else. */
  prepaid_credit_amount_cents?: number | null;
  /** What progressive invoices billed of this invoice's usage before it, taken off its total. */
  progressive_billing_credit_amount_cents?: number | null;
  /** Why the invoice was made, for each subscription on it. */
  billing_periods?: { external_subscription_id?: string | null; invoicing_reason?: string | null }[] | null;
  fees?: LagoFee[];
  /** The subscriptions this invoice bills (Lago's invoice object lists them). */
  subscriptions?: { lago_id?: string | null; external_id?: string | null; plan_code?: string | null }[] | null;
}

/**
 * How much of an invoice-wide deduction is for these of its fees. Lago says what its coupons take off each fee
 * (FeeSerializer and AppliedCouponService, v1.57.0, read 2026-12-16); where it does not (an older version, credit notes,
 * an invoice that also takes off what was billed ahead, which Lago adds to the same field), by the fees' amounts.
 */
function shareOf(deduction: number, inv: LagoInvoice, fees: LagoFee[], perFee: boolean): number {
  const every = (inv.fees ?? []).filter((f) => f.invoiceable !== false);
  if (deduction === 0 || fees.length === every.length) return deduction;
  const add = (of: LagoFee[], by: (f: LagoFee) => string | number) => of.reduce((s, f) => s.plus(String(by(f))), new Decimal(0));
  const whole = (d: Decimal) => exactMinor(d.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(), `Lago invoice ${inv.number || inv.lago_id} deduction`);
  if (perFee && every.every((f) => f.precise_coupons_amount_cents !== undefined && f.precise_coupons_amount_cents !== null)) return whole(add(fees, (f) => f.precise_coupons_amount_cents!));
  return shareByAmount(deduction, fees.map((f) => f.amount_cents), every.map((f) => f.amount_cents), `Lago invoice ${inv.number || inv.lago_id} deduction`);
}

/**
 * The invoices carrying each customer's charges for the period, normalized. Draft invoices are listed in a
 * warning and not compared: their amounts can still change.
 */
export async function fetchLagoInvoices(
  client: ReadOnlyClient,
  customers: string[],
  period: { start: string; end: string },
  links: LagoPlanLink[],
  opts: { dimensionKey?: string } = {},
): Promise<InvoiceRead> {
  const invoices: NormalizedInvoice[] = [];
  /** Invoices made by hand since the period began: they may be for usage its invoice lacks (engine/by-hand.ts in core). */
  const byHand: NormalizedInvoice[] = [];
  const warnings: string[] = [];
  const { heldBack, hold } = heldInvoices();
  const plans = plansBilled('Lago', links.map((l) => ({ plan: l.plan, usage: l.billableMetric, ...(l.planCode ? { code: l.planCode } : {}) })));
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  // Arrears: a period's usage is invoiced when its billing period closes, which a quarter or a year does long after a month.
  const from = day(ms(period.start));
  const to = day(ms(period.end) + LONGEST_BILLING_PERIOD_DAYS * 86_400_000);
  for (const customer of customers) {
    const list = await all<LagoInvoice>(client, '/invoices', 'invoices', { external_customer_id: customer, issuing_date_from: from, issuing_date_to: to });
    const leftOut = leftOutUsage('Lago', customer, period);
    const ahead = billedAhead('Lago', customer, 'progressive billing');
    for (const summary of list) {
      if (summary.status === 'voided' || summary.status === 'deleted') continue;
      const ofItsOwn = summary.invoice_type === 'add_on' || summary.invoice_type === 'one_off';
      if (summary.invoice_type === 'credit') continue;
      const { invoice: inv } = await client.get<{ invoice: LagoInvoice }>(`/invoices/${encodeURIComponent(summary.lago_id)}`);
      if (ofItsOwn) {
        const lines = (inv.fees ?? []).filter((f) => f.invoiceable !== false && f.amount_cents > 0).map((f, i): NormalizedInvoiceLine => ({
          // (Made while the period ran, it is as a rule something else they bought: without its origin, it counts only where
          // it comes to exactly what is missing.)
          id: f.lago_id ?? `${inv.lago_id}#${i}`, kind: 'other', ...(inv.issuing_date < day(ms(period.end)) ? {} : { origin: 'one_off' as const }), amountMinor: exactMinor(f.amount_cents, `Lago invoice ${inv.number || inv.lago_id} fee`),
          ...(f.description || f.item.name ? { description: f.description || f.item.name } : {}),
        }));
        // Dated after the period whenever it was issued: it bills none of the period's time, and is not compared with it.
        const at = new Date(Math.max(ms(inv.issuing_date), ms(period.end))).toISOString().replace('.000Z', 'Z');
        if (lines.length) byHand.push({ id: inv.number || inv.lago_id, customer, period: { start: at, end: at }, currency: inv.currency.toLowerCase(), status: inv.status, minorUnitDigits: lagoDigits(inv.currency), lines, totalMinor: lines.reduce((s, l) => addMinor(s, l.amountMinor), 0), creditNotesUnread: true, source: 'lago' });
        continue;
      }
      const fees = (inv.fees ?? []).filter((f) => f.invoiceable !== false && (f.from_date && f.to_date ? inside(f.from_date, f.to_date, period) : false));
      for (const f of inv.fees ?? []) {
        if (f.invoiceable === false || f.item.type !== 'charge' || isTopUp(f) || fees.includes(f) || !billsUnits(f.units)) continue;
        leftOut.note(inv.number || inv.lago_id, f.from_date ? ms(f.from_date) : null, f.to_date ? inclusiveEnd(f.to_date) : null, plans.has(f.item.code));
      }
      if (fees.length === 0) continue;
      const name = inv.number || inv.lago_id;
      const credit = exactMinor(inv.progressive_billing_credit_amount_cents ?? 0, `Lago invoice ${name} progressive billing credit`);
      // A failed one was not issued (a tax error, say) and is retried: its fees are not billed yet, and not lost.
      if (inv.status === 'draft' || inv.status === 'pending' || inv.status === 'failed') {
        warnings.push(`Lago invoice ${inv.number} for ${customer} ${inv.status === 'failed' ? 'failed to generate' : `is still ${inv.status}`}; it is not compared until it is finalized.`);
        hold(customer, `invoice ${inv.number} is ${inv.status}`);
        continue;
      }
      if (inv.invoice_type === 'progressive_billing') {
        const billed = fees.filter((f) => f.item.type === 'charge').reduce((s, f) => addMinor(s, exactMinor(f.amount_cents, `Lago invoice ${name} fee`)), 0);
        ahead.invoice(name, addMinor(billed, -credit));
        continue;
      }
      // What an invoice takes off is for the usage it bills: one that has only a fee of this period takes off the usage
      // billed ahead in the period before.
      if (fees.some((f) => f.item.type === 'charge')) ahead.takes(credit);
      const lines: NormalizedInvoiceLine[] = fees.map((f, i) => {
        const id = f.lago_id ?? `${inv.lago_id}#${i}`;
        const description = f.item.invoice_display_name || f.item.name || f.description || f.item.code;
        // One invoice bills all of a customer's subscriptions that are due: a fee or a minimum is of its own.
        const of = f.external_subscription_id ?? ((inv.subscriptions ?? []).length === 1 ? inv.subscriptions![0]!.external_id : undefined);
        const z = (t: number) => new Date(t).toISOString().replace('.000Z', 'Z');
        const linePeriod = f.from_date && f.to_date ? { period: { start: z(ms(f.from_date)), end: z(inclusiveEnd(f.to_date)) } } : {};
        if (isTopUp(f)) return { id, kind: plans.has(f.item.code) ? 'minimum' : 'other', description: `${description}: up to the charge's minimum`, amountMinor: exactMinor(f.amount_cents, `Lago invoice ${name} fee ${id}`), ...linePeriod, ...(plans.has(f.item.code) ? { priceRef: f.item.code, minimumOn: 'usage', ...(of ? { subscription: of } : {}) } : {}) };
        if (f.item.type === 'charge' && plans.has(f.item.code)) {
          // The fee's own subscription, as it was: one that changed plan has two, under the same ID of yours.
          const subs = inv.subscriptions ?? [];
          const byId = subs.filter((s) => Boolean(f.lago_subscription_id) && s.lago_id === f.lago_subscription_id);
          const own = byId.length ? byId : subs.filter((s) => Boolean(f.external_subscription_id) && s.external_id === f.external_subscription_id);
          plans.bills(customer, f.item.code, { quantity: f.units, codes: (own.length ? own : subs).map((s) => s.plan_code) });
          const v = opts.dimensionKey ? f.item.grouped_by?.[opts.dimensionKey] : undefined;
          // Lago serializes units as Ruby BigDecimals ("1200.0", "0.12e4"): normalize them.
          return { id, kind: 'usage', description, quantity: new Decimal(f.units).toString(), amountMinor: exactMinor(f.amount_cents, `Lago invoice ${inv.number || inv.lago_id} fee ${id}`), priceRef: f.item.code, ...linePeriod, ...(of ? { subscription: of } : {}), ...(v ? { dimension: v } : {}) };
        }
        const kind = f.item.type === 'subscription' ? 'base_fee' : f.item.type === 'commitment' ? 'minimum' : f.item.type === 'credit' ? 'credit' : 'other';
        // A charge on a metric no plan names: usage, of another metric than the one this run counts.
        const unmatched = f.item.type === 'charge' && billsUnits(f.units) ? { priceRef: f.item.code, unmatchedUsage: 'other_meter' as const } : {};
        return { id, kind, description, ...(kind === 'base_fee' && f.units ? { quantity: new Decimal(f.units).toString() } : {}), amountMinor: exactMinor(f.amount_cents, `Lago invoice ${inv.number || inv.lago_id} fee ${id}`), ...linePeriod, ...(of && (kind === 'base_fee' || kind === 'minimum') ? { subscription: of } : {}), ...unmatched };
      });
      // Coupons, credit notes and prepaid credits are for the whole invoice, which bills other time as well (usage in arrears beside the
      // next period's fee): the part that is this period's.
      const coupons = exactMinor(inv.coupons_amount_cents ?? 0, `Lago invoice ${name} coupons`);
      const notes = exactMinor(inv.credit_notes_amount_cents ?? 0, `Lago invoice ${name} credit notes`);
      const couponsHere = shareOf(coupons, inv, fees, credit === 0);
      const notesHere = shareOf(notes, inv, fees, false);
      const prepaid = exactMinor(inv.prepaid_credit_amount_cents ?? 0, `Lago invoice ${name} prepaid credits`);
      const prepaidHere = shareOf(prepaid, inv, fees, false);
      // Only where the invoice has nothing but this usage did the wallet pay for that, whatever it is limited to.
      const onlyUsage = credit === 0 && (inv.taxes_amount_cents ?? 0) === 0 && (inv.fees ?? []).every((f) => f.invoiceable === false || f.amount_cents === 0 || (fees.includes(f) && f.item.type === 'charge' && plans.has(f.item.code)));
      const creditUnknown = notes !== 0 ? 'credit notes paid for part of it' : prepaid !== 0 && !onlyUsage ? 'Lago does not say what its prepaid credits paid for, with other charges, tax or usage billed ahead on it' : undefined;
      if (couponsHere) lines.push({ id: `${inv.lago_id}#coupons`, kind: 'discount', description: couponsHere === coupons ? 'Coupons' : 'Coupons, the part for this period\'s fees', amountMinor: -couponsHere });
      if (notesHere) lines.push({ id: `${inv.lago_id}#credit_notes`, kind: 'credit', description: notesHere === notes ? 'Credit notes' : 'Credit notes, the part for this period\'s fees', amountMinor: -notesHere });
      if (prepaidHere) lines.push({ id: `${inv.lago_id}#prepaid_credits`, kind: 'credit', description: prepaidHere === prepaid ? 'Prepaid credits' : 'Prepaid credits, the part for this period\'s fees', amountMinor: -prepaidHere });
      invoices.push({
        id: inv.number || inv.lago_id, customer, period, currency: inv.currency.toLowerCase(), status: inv.status, ...subscriptionOf((inv.subscriptions ?? []).map((s) => s.external_id)), lines,
        ...(creditUnknown ? { creditUnknown } : {}), minorUnitDigits: lagoDigits(inv.currency), totalMinor: lines.reduce((s, l) => addMinor(s, l.amountMinor), 0), creditNotesUnread: true, source: 'lago',
      });
    }
    ahead.settle(invoices, hold, warnings);
    leftOut.settle(invoices.some((i) => i.customer === customer && i.lines.some((l) => l.kind === 'usage')), hold, warnings);
  }
  return { invoices: [...invoices, ...byHand], ...plans.settle(invoices.map((i) => i.customer)), warnings, heldBack };
}
